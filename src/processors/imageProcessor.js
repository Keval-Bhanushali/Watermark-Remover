import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  detectAllGeminiWatermarks,
  getGeminiAlphaMap,
  solveOptimalAlphaGain
} from '../core/alphaCatalog.js';
import {
  applyReverseAlpha,
  computePreservationReport
} from '../core/reverseAlpha.js';
import { buildRectMask, buildSparkleMask, inpaintMaskedRegion } from '../core/inpaint.js';
import { removeBackgroundFromRgba } from '../core/backgroundRemover.js';
import { enhanceImageRgba, resolveScaleFactor } from '../core/enhance.js';

/**
 * Single source of truth for output format rules:
 *  1) If Background Removal is enabled -> ALWAYS 'png' (transparent RGBA)
 *  2) If explicit format override ('png'|'jpeg'|'webp'|'tiff') -> honor it
 *  3) If input is WEBP -> ALWAYS convert to 'jpeg' (.jpg)
 *  4) Otherwise keep lossless/max-fidelity format ('png' for PNG, 'jpeg' for JPG, 'tiff' for TIFF)
 */
export function resolveTargetImageFormat(inputFormatOrPath, options = {}) {
  if (options.removeBackground === true) return 'png';

  const qm = options.qualityMode || 'auto';
  if (qm === 'png') return 'png';
  if (qm === 'jpg' || qm === 'jpeg') return 'jpeg';
  if (qm === 'webp') return 'webp';
  if (qm === 'tiff' || qm === 'tif') return 'tiff';

  const rawFmt = String(inputFormatOrPath || '').toLowerCase().replace(/^\./, '');
  const norm = rawFmt === 'jpg' ? 'jpeg' : rawFmt;

  // Required rule: WebP uploads always convert to JPG unless background removal is selected
  if (norm === 'webp') return 'jpeg';
  if (qm === 'lossless') {
    if (norm === 'tiff') return 'tiff';
    return 'png';
  }
  if (norm === 'jpeg') return 'jpeg';
  if (norm === 'tiff') return 'tiff';
  return 'png';
}

export function formatToExtension(targetFormat) {
  if (targetFormat === 'jpeg') return '.jpg';
  if (targetFormat === 'webp') return '.webp';
  if (targetFormat === 'tiff') return '.tiff';
  return '.png';
}

/**
 * Inspect an image without modifying it and detect Gemini watermark placement.
 */
export async function analyzeImage(inputPath, options = {}) {
  const image = sharp(inputPath, { failOn: 'none' });
  const meta = await image.metadata();
  const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  const multi = await detectAllGeminiWatermarks(data, info.width, info.height, {
    searchShift: options.searchShift !== false,
    autoGain: options.autoGain !== false,
    minConfidence: options.minConfidence ?? 0.22
  });

  const primary = multi.detections[0] || multi.primary;
  return {
    width: info.width,
    height: info.height,
    channels: meta.channels || info.channels,
    format: meta.format,
    hasAlpha: Boolean(meta.hasAlpha),
    space: meta.space,
    detection: {
      detected: multi.detected,
      count: multi.count,
      confidence: primary?.confidence ?? 0,
      config: primary?.config || multi.fallbackConfig,
      detections: multi.detections.map((d) => ({ ...d.config, confidence: d.confidence, needsInpaintFallback: d.needsInpaintFallback }))
    }
  };
}

async function applyWatermarkStage(working, width, height, metaFormat, options = {}) {
  const mode = options.mode || 'auto';
  let appliedMode = mode;
  let region = null;
  let detectionInfo = null;

  if (mode === 'none') {
    return { appliedMode: 'none', region: null, detectionInfo: { method: 'none' } };
  }

  if (mode === 'inpaint') {
    const boxes = resolveBoxes(options, width, height);
    let totalModified = 0;
    for (const box of boxes) {
      const boxMask = buildRectMask(width, height, box);
      const res = inpaintMaskedRegion(working, width, height, boxMask, box, {
        iterations: options.inpaintIterations ?? 56
      });
      totalModified += res.modifiedPixels;
    }
    if (options.customMask && options.customMask.length === width * height) {
      const res = inpaintMaskedRegion(working, width, height, options.customMask, null, {
        iterations: options.inpaintIterations ?? 56
      });
      totalModified += res.modifiedPixels;
    }
    region = boxes[0] || { x: 0, y: 0, width, height };
    detectionInfo = { method: 'inpaint', boxes, modifiedPixels: totalModified };
    return { appliedMode, region, detectionInfo };
  }

  if (mode === 'sparkle-inpaint') {
    const size = Math.max(8, Math.round(options.logoSize || (width > 1024 && height > 1024 ? 96 : 48)));
    const variant = options.variant || (size <= 52 ? '48' : '96');
    const alphaMap = await getGeminiAlphaMap(size, variant);
    const margin = size >= 80 ? 64 : 32;
    region = {
      x: Math.max(0, Math.min(width - size, Math.round(options.x ?? (width - margin - size)))),
      y: Math.max(0, Math.min(height - size, Math.round(options.y ?? (height - margin - size)))),
      width: size,
      height: size
    };
    const { mask, bounds } = buildSparkleMask(width, height, region, alphaMap, { dilatePx: options.dilatePx ?? 2 });
    const res = inpaintMaskedRegion(working, width, height, mask, bounds, { iterations: 48 });
    detectionInfo = { method: 'sparkle-inpaint', variant, modifiedPixels: res.modifiedPixels };
    return { appliedMode, region, detectionInfo };
  }

  let alphaMap;
  let alphaGain = options.alphaGain;
  const logoValue = options.logoValue ?? 255;

  if (mode === 'reverse-alpha' && options.x != null && options.y != null && options.logoSize) {
    const size = Math.max(8, Math.round(options.logoSize));
    const variant = options.variant || (size <= 52 ? '48' : '96');
    alphaMap = await getGeminiAlphaMap(size, variant);
    region = {
      x: Math.max(0, Math.min(width - size, Math.round(options.x))),
      y: Math.max(0, Math.min(height - size, Math.round(options.y))),
      width: size,
      height: size
    };
    if (!Number.isFinite(alphaGain)) {
      alphaGain = options.autoGain !== false
        ? solveOptimalAlphaGain(working, width, height, region.x, region.y, size, alphaMap, logoValue)
        : 1.0;
    }
    applyReverseAlpha(working, width, height, region, alphaMap, {
      alphaGain,
      logoValue,
      deRing: options.deRing ?? (metaFormat === 'jpeg' || metaFormat === 'webp')
    });
    detectionInfo = { method: 'manual-reverse-alpha', confidence: 1, alphaGain, variant, count: 1 };
    return { appliedMode, region, detectionInfo };
  }

  // Auto multi-watermark detection & removal
  const multi = await detectAllGeminiWatermarks(working, width, height, {
    searchShift: options.searchShift !== false,
    autoGain: mode === 'auto' || !Number.isFinite(alphaGain),
    minConfidence: options.minConfidence ?? 0.22
  });

  if (!multi.detected && !options.force) {
    appliedMode = 'skipped-clean';
    detectionInfo = {
      method: 'auto-detect',
      detected: false,
      count: 0,
      confidence: multi.primary?.confidence ?? 0,
      reason: 'No watermark detected above confidence threshold (not proof image is watermark-free).'
    };
    return { appliedMode, region: null, detectionInfo };
  }

  const targets = multi.detected
    ? multi.detections
    : [{
        confidence: multi.primary?.confidence ?? 0,
        needsInpaintFallback: multi.primary?.needsInpaintFallback ?? false,
        alphaMap: multi.fallbackAlphaMap,
        config: multi.fallbackConfig
      }];

  const removedRegions = [];
  for (const t of targets) {
    if (!t.config || !t.alphaMap) continue;
    const gain = (mode !== 'auto' && Number.isFinite(alphaGain)) ? alphaGain : (t.config.alphaGain ?? 1.0);
    const useSparkleInpaint = mode === 'auto' && t.needsInpaintFallback;

    let appliedBox = t.config;
    let inpaintStatus = null;
    if (useSparkleInpaint) {
      const { mask, bounds } = buildSparkleMask(width, height, t.config, t.alphaMap, { dilatePx: 2 });
      const inpaintRes = inpaintMaskedRegion(working, width, height, mask, bounds, { iterations: 48 });
      inpaintStatus = inpaintRes.status || 'ok';
      appliedBox = bounds;
    } else {
      applyReverseAlpha(working, width, height, t.config, t.alphaMap, {
        alphaGain: gain,
        logoValue,
        deRing: options.deRing ?? (metaFormat === 'jpeg' || metaFormat === 'webp' || (t.config.logoSize !== 48 && t.config.logoSize !== 96))
      });
    }
    removedRegions.push({ ...t.config, ...appliedBox, confidence: t.confidence, inpainted: useSparkleInpaint, ...(inpaintStatus ? { inpaintStatus } : {}) });
  }

  region = unionRegions(removedRegions);
  detectionInfo = {
    method: removedRegions.some((r) => r.inpainted) ? 'auto-hybrid-multi' : (multi.detected ? 'auto-reverse-alpha' : 'forced-reverse-alpha'),
    detected: multi.detected,
    count: removedRegions.length,
    confidence: targets[0]?.confidence ?? 0,
    alphaGain: targets[0]?.config?.alphaGain ?? 1.0,
    variant: targets[0]?.config?.variant,
    regions: removedRegions
  };

  return { appliedMode, region, detectionInfo };
}

function unionRegions(regions) {
  if (!regions || regions.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of regions) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export const IMAGE_STATUS = {
  PROCESSED: 'processed',
  SKIPPED: 'skipped',
  DETECTION_UNCERTAIN: 'detection_uncertain',
  MANUAL_REVIEW_REQUIRED: 'manual_review_required',
  PROCESSING_FAILED: 'processing_failed'
};

async function validateProcessedOutput(outputPath, expectedWidth, expectedHeight, targetFormat, hadAlpha, preservation, metadataPreserved) {
  try {
    const stat = await fs.stat(outputPath);
    if (!stat || stat.size <= 0) {
      return { passed: false, fileValid: false, reason: 'Output file is empty.' };
    }
    const outMeta = await sharp(outputPath, { failOn: 'none' }).metadata();
    const dimensionsMatch = outMeta.width === expectedWidth && outMeta.height === expectedHeight;
    const expectedChannels = targetFormat === 'jpeg' ? 3 : (hadAlpha ? 4 : 3);
    const channelIntegrity = targetFormat === 'jpeg'
      ? outMeta.channels === 3
      : (hadAlpha ? Boolean(outMeta.hasAlpha) : outMeta.channels >= 3);
    const outsideBitExact = preservation ? preservation.outsideModifiedPixels === 0 : true;
    const passed = dimensionsMatch && channelIntegrity && outsideBitExact;
    return {
      passed,
      fileValid: true,
      dimensionsMatch,
      expectedDimensions: `${expectedWidth}x${expectedHeight}`,
      actualDimensions: `${outMeta.width}x${outMeta.height}`,
      channelIntegrity,
      expectedChannels,
      actualChannels: outMeta.channels,
      outsideBitExact,
      metadataPreserved,
      reason: passed ? 'All QA checks passed.' : 'One or more QA checks failed.'
    };
  } catch (err) {
    return { passed: false, fileValid: false, reason: err?.message || 'Failed to validate output file.' };
  }
}

function resolveImageStatus(appliedMode, detectionInfo, hadOverlayFailure, qa) {
  if (!qa.passed && (!qa.fileValid || !qa.dimensionsMatch || !qa.channelIntegrity)) {
    return IMAGE_STATUS.PROCESSING_FAILED;
  }
  if (hadOverlayFailure || !qa.outsideBitExact) {
    return IMAGE_STATUS.MANUAL_REVIEW_REQUIRED;
  }
  if (appliedMode === 'skipped-clean') {
    return IMAGE_STATUS.SKIPPED;
  }
  if (detectionInfo?.detected && (detectionInfo.confidence ?? 0) < 0.42) {
    return IMAGE_STATUS.DETECTION_UNCERTAIN;
  }
  return IMAGE_STATUS.PROCESSED;
}

/**
 * Remove watermark, optionally remove background (-> PNG), and automatically enhance image quality
 * (text clarity, colors, brightness, contrast, sharpness).
 */
export async function processImageFile(inputPath, outputPath, options = {}) {
  const img = sharp(inputPath, { failOn: 'none' });
  const meta = await img.metadata();
  const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  const originalCopy = new Uint8ClampedArray(data);
  let working = new Uint8ClampedArray(data);
  let width = info.width;
  let height = info.height;

  // 1. Watermark Removal
  const { appliedMode, region, detectionInfo } = await applyWatermarkStage(
    working,
    width,
    height,
    meta.format,
    options
  );

  const preservation = computePreservationReport(originalCopy, working, width, height, region);

  // 2. Optional Background Removal (forces transparent PNG output)
  let bgRemovalInfo = null;
  if (options.removeBackground === true) {
    const bgRes = await removeBackgroundFromRgba(working, width, height);
    working = bgRes.rgba;
    bgRemovalInfo = { applied: true, method: bgRes.method };
  }

  // 3. Automatic Quality Enhancement (default ON unless explicitly turned off)
  const enhanceRes = await enhanceImageRgba(working, width, height, {
    autoEnhance: options.autoEnhance !== false,
    enhanceStrength: options.enhanceStrength ?? (options.autoEnhance === false ? 'off' : 'balanced'),
    upscale: options.upscale
  });
  working = enhanceRes.rgba;
  width = enhanceRes.width;
  height = enhanceRes.height;

  // 4. Encode output following WebP->JPG and BG-Remove->PNG rules
  const targetFormat = resolveTargetImageFormat(meta.format, options);
  const outBuf = Buffer.from(working.buffer, working.byteOffset, working.byteLength);
  let pipeline = sharp(outBuf, {
    raw: { width, height, channels: 4 }
  });

  if (targetFormat === 'jpeg') {
    pipeline = pipeline.flatten({ background: '#ffffff' });
  } else if (!meta.hasAlpha && !options.removeBackground) {
    pipeline = pipeline.removeAlpha();
  }

  if (options.preserveMetadata !== false) {
    pipeline = pipeline.withMetadata();
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  if (targetFormat === 'png') {
    await pipeline.png({ compressionLevel: 4, adaptiveFiltering: true }).toFile(outputPath);
  } else if (targetFormat === 'webp') {
    await pipeline.webp({ lossless: true, effort: 4 }).toFile(outputPath);
  } else if (targetFormat === 'tiff') {
    await pipeline.tiff({ compression: 'lzw' }).toFile(outputPath);
  } else {
    // Full 4:4:4 chroma Q100 via standard libjpeg-turbo avoids mozjpeg trellis search overhead (10-50x faster on 3x HD!)
    await pipeline.jpeg({ quality: 100, chromaSubsampling: '4:4:4', mozjpeg: false }).toFile(outputPath);
  }

  const outStat = await fs.stat(outputPath);
  const hadAlpha = targetFormat !== 'jpeg' && (Boolean(meta.hasAlpha) || options.removeBackground === true);
  const metadataPreserved = options.preserveMetadata !== false;
  const qa = await validateProcessedOutput(
    outputPath,
    width,
    height,
    targetFormat,
    hadAlpha,
    preservation,
    metadataPreserved
  );
  const hadOverlayFailure = Boolean(
    detectionInfo?.regions?.some((r) => r.inpaintStatus && r.inpaintStatus !== 'ok')
  );
  const status = resolveImageStatus(appliedMode, detectionInfo, hadOverlayFailure, qa);

  return {
    status,
    outputPath,
    inputFormat: meta.format,
    targetFormat,
    width,
    height,
    appliedMode,
    region,
    detectionInfo,
    bgRemovalInfo,
    enhanced: enhanceRes.applied,
    preservation,
    qa,
    outputBytes: outStat.size
  };
}

/**
 * Generate BOTH 4x watermark loupe comparison AND full-image comparison (showing auto-enhance + BG removal).
 */
export async function generateImagePreviewPair(inputPath, options = {}) {
  const img = sharp(inputPath, { failOn: 'none' });
  const meta = await img.metadata();
  const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  const origW = info.width;
  const origH = info.height;
  let working = new Uint8ClampedArray(data);

  const { region, detectionInfo } = await applyWatermarkStage(
    working,
    origW,
    origH,
    meta.format,
    { ...options, force: Boolean(options.force) }
  );

  if (options.removeBackground === true) {
    const bgRes = await removeBackgroundFromRgba(working, origW, origH);
    working = bgRes.rgba;
  }

  const scaleFactor = resolveScaleFactor(options.upscale);
  const enhanceRes = await enhanceImageRgba(working, origW, origH, {
    autoEnhance: options.autoEnhance !== false,
    enhanceStrength: options.enhanceStrength ?? (options.autoEnhance === false ? 'off' : 'balanced'),
    upscale: scaleFactor
  });
  working = enhanceRes.rgba;
  const outW = enhanceRes.width;
  const outH = enhanceRes.height;

  const effRegion = region || {
    x: Math.max(0, origW - 80),
    y: Math.max(0, origH - 80),
    width: Math.min(48, origW),
    height: Math.min(48, origH)
  };

  // Pad crop by 24px around watermark for 4x loupe
  const pad = 24;
  const cx = Math.max(0, effRegion.x - pad);
  const cy = Math.max(0, effRegion.y - pad);
  const cw = Math.min(origW - cx, effRegion.width + pad * 2);
  const ch = Math.min(origH - cy, effRegion.height + pad * 2);

  const maxPreviewDim = 1920;
  const previewScaleDown = Math.min(1, maxPreviewDim / Math.max(outW, outH));
  const previewW = Math.max(1, Math.round(outW * previewScaleDown));
  const previewH = Math.max(1, Math.round(outH * previewScaleDown));

  const beforeRaw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const afterRaw = Buffer.from(working.buffer, working.byteOffset, working.byteLength);

  let fullAfterPipe = sharp(afterRaw, { raw: { width: outW, height: outH, channels: 4 } });
  if (previewW !== outW || previewH !== outH) {
    fullAfterPipe = fullAfterPipe.resize(previewW, previewH, { kernel: sharp.kernel.lanczos3 });
  }

  let fullBeforePipe = sharp(beforeRaw, { raw: { width: origW, height: origH, channels: 4 } });
  if (previewW !== origW || previewH !== origH) {
    fullBeforePipe = fullBeforePipe.resize(previewW, previewH, {
      kernel: scaleFactor > 1 ? sharp.kernel.nearest : sharp.kernel.lanczos3
    });
  }

  let loupeBeforePipe = sharp(beforeRaw, { raw: { width: origW, height: origH, channels: 4 } })
    .extract({ left: cx, top: cy, width: cw, height: ch });
  if (scaleFactor > 1) {
    loupeBeforePipe = loupeBeforePipe.resize(cw * scaleFactor, ch * scaleFactor, { kernel: sharp.kernel.nearest });
  }

  const loupeAfterPipe = sharp(afterRaw, { raw: { width: outW, height: outH, channels: 4 } })
    .extract({
      left: cx * scaleFactor,
      top: cy * scaleFactor,
      width: Math.min(outW - cx * scaleFactor, cw * scaleFactor),
      height: Math.min(outH - cy * scaleFactor, ch * scaleFactor)
    });

  const usePngFull = options.removeBackground === true || meta.hasAlpha;
  const encodeFull = (pipe) => usePngFull
    ? pipe.png({ compressionLevel: 4 }).toBuffer()
    : pipe.removeAlpha().jpeg({ quality: 93, chromaSubsampling: '4:4:4' }).toBuffer();
  const fullMime = usePngFull ? 'image/png' : 'image/jpeg';

  const [beforePng, afterPng, fullBeforeBuf, fullAfterBuf] = await Promise.all([
    loupeBeforePipe.png({ compressionLevel: 2 }).toBuffer(),
    loupeAfterPipe.png({ compressionLevel: 2 }).toBuffer(),
    encodeFull(fullBeforePipe),
    encodeFull(fullAfterPipe)
  ]);

  return {
    imageWidth: origW,
    imageHeight: origH,
    outputWidth: outW,
    outputHeight: outH,
    scaleFactor,
    cropBox: { x: cx, y: cy, width: cw, height: ch },
    watermarkRegion: effRegion,
    targetFormat: resolveTargetImageFormat(meta.format, options),
    detection: {
      detected: detectionInfo?.detected ?? true,
      count: detectionInfo?.count ?? 1,
      confidence: detectionInfo?.confidence ?? 1,
      config: effRegion,
      regions: detectionInfo?.regions || [effRegion]
    },
    beforeDataUrl: `data:image/png;base64,${beforePng.toString('base64')}`,
    afterDataUrl: `data:image/png;base64,${afterPng.toString('base64')}`,
    fullBeforeDataUrl: `data:${fullMime};base64,${fullBeforeBuf.toString('base64')}`,
    fullAfterDataUrl: `data:${fullMime};base64,${fullAfterBuf.toString('base64')}`
  };
}

function resolveBoxes(options, width, height) {
  if (Array.isArray(options.boxes) && options.boxes.length > 0) {
    return options.boxes.map((b) => ({
      x: Math.max(0, Math.round(b.x)),
      y: Math.max(0, Math.round(b.y)),
      width: Math.max(4, Math.min(width - Math.round(b.x), Math.round(b.width))),
      height: Math.max(4, Math.min(height - Math.round(b.y), Math.round(b.height)))
    }));
  }
  const size = options.logoSize || (width > 1024 && height > 1024 ? 96 : 48);
  const margin = options.margin ?? (size >= 80 ? 64 : 32);
  return [{
    x: options.x ?? Math.max(0, width - margin - size),
    y: options.y ?? Math.max(0, height - margin - size),
    width: options.width ?? size,
    height: options.height ?? size
  }];
}
