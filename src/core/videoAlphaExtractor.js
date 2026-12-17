import { spawn } from 'node:child_process';
import {
  ALPHA_THRESHOLD,
  analyzeAlphaGainAndResidual,
  detectAllGeminiWatermarks,
  getGeminiAlphaMap,
  scoreTemplateMatch
} from './alphaCatalog.js';

/**
 * Sample N evenly spaced frames (ROI or full corner) from a video using fast input seeking.
 * Reads only the corner crop to keep memory minimal even on multi-hour 4K videos.
 */
export async function sampleVideoFrames(videoPath, probeInfo, options = {}) {
  const duration = Math.max(0.5, probeInfo.duration || 1);
  const count = Math.min(options.sampleCount || 28, Math.max(8, Math.floor(duration * 2)));
  const roi = options.roi || {
    x: 0,
    y: 0,
    width: probeInfo.width,
    height: probeInfo.height
  };

  const frames = [];
  const timestamps = Array.isArray(options.timestamps) ? options.timestamps : [];
  if (timestamps.length === 0) {
    for (let i = 0; i < count; i++) {
      // Avoid exact 0.0 and exact EOF where fades or black frames often happen
      const frac = (i + 0.5) / count;
      const ts = Math.min(Math.max(0.05, frac * duration), Math.max(0.05, duration - 0.1));
      timestamps.push(ts);
    }
  }

  // Extract in small concurrent batches (6 at a time) for speed without spiking CPU
  const batchSize = 6;
  for (let i = 0; i < timestamps.length; i += batchSize) {
    const batch = timestamps.slice(i, i + batchSize);
    const extracted = await Promise.all(
      batch.map((ts) => extractSingleRoiFrame(videoPath, ts, roi))
    );
    for (const f of extracted) {
      if (f) frames.push(f);
    }
  }
  return { frames, roi };
}

function extractSingleRoiFrame(videoPath, timestampSec, roi) {
  return new Promise((resolve) => {
    const cropFilter = `crop=${roi.width}:${roi.height}:${roi.x}:${roi.y},format=rgba`;
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-ss', timestampSec.toFixed(3),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', cropFilter,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      'pipe:1'
    ];
    const proc = spawn('ffmpeg', args);
    const chunks = [];
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const buf = Buffer.concat(chunks);
      const expected = roi.width * roi.height * 4;
      if (buf.length < expected) return resolve(null);
      resolve(new Uint8Array(buf.buffer, buf.byteOffset, expected));
    });
  });
}

function computeTemporalFrameStats(frames, pxCount) {
  const meanRgba = new Uint8ClampedArray(pxCount * 4);
  const stdMap = new Float32Array(pxCount);
  const minLum = new Float32Array(pxCount).fill(255);
  const maxLum = new Float32Array(pxCount).fill(0);

  const sums = new Float64Array(pxCount * 3);
  const sqSums = new Float64Array(pxCount);

  for (const f of frames) {
    for (let i = 0; i < pxCount; i++) {
      const j = i * 4;
      sums[i * 3] += f[j];
      sums[i * 3 + 1] += f[j + 1];
      sums[i * 3 + 2] += f[j + 2];
      const lum = 0.2126 * f[j] + 0.7152 * f[j + 1] + 0.0722 * f[j + 2];
      sqSums[i] += lum * lum;
      if (lum < minLum[i]) minLum[i] = lum;
      if (lum > maxLum[i]) maxLum[i] = lum;
    }
  }

  const n = frames.length;
  for (let i = 0; i < pxCount; i++) {
    const j = i * 4;
    const mr = sums[i * 3] / n;
    const mg = sums[i * 3 + 1] / n;
    const mb = sums[i * 3 + 2] / n;
    meanRgba[j] = Math.round(mr);
    meanRgba[j + 1] = Math.round(mg);
    meanRgba[j + 2] = Math.round(mb);
    meanRgba[j + 3] = 255;
    const ml = (0.2126 * mr + 0.7152 * mg + 0.0722 * mb);
    const variance = Math.max(0, sqSums[i] / n - ml * ml);
    stdMap[i] = Math.sqrt(variance);
  }
  return { meanRgba, stdMap, minLum, maxLum };
}

async function matchPrimarySparkle(frames, meanRgba, cornerRoi, width, height) {
  const midFrame = frames[Math.floor(frames.length / 2)];
  const sparkleCandidates = [];

  for (const size of [48, 96, 36, 40, 64, 72]) {
    if (size > cornerRoi.width || size > cornerRoi.height) continue;
    const alphaMap = await getGeminiAlphaMap(size, size <= 52 ? '48' : '96');
    for (const margin of [24, 32, 48, 64, 96, 128, 192]) {
      const gx = width - margin - size;
      const gy = height - margin - size;
      const lx = gx - cornerRoi.x;
      const ly = gy - cornerRoi.y;
      if (lx < 0 || ly < 0 || lx + size > cornerRoi.width || ly + size > cornerRoi.height) continue;

      const sMean = scoreTemplateMatch(meanRgba, cornerRoi.width, cornerRoi.height, lx, ly, size, alphaMap);
      const sMid = scoreTemplateMatch(midFrame, cornerRoi.width, cornerRoi.height, lx, ly, size, alphaMap);
      const combined = Math.max(sMean.combined, 0.65 * sMean.combined + 0.35 * sMid.combined);
      sparkleCandidates.push({ size, margin, gx, gy, lx, ly, alphaMap, combined, sMean });
    }
  }

  sparkleCandidates.sort((a, b) => b.combined - a.combined);
  const topSparkle = sparkleCandidates[0];

  let adaptiveSparkle = null;
  if (!topSparkle || topSparkle.combined < 0.5) {
    const defaultSize = (width > 1024 && height > 1024) ? 96 : 48;
    const defaultMargin = (width > 1024 && height > 1024) ? 64 : 32;
    const alphaMap = await getGeminiAlphaMap(defaultSize, defaultSize <= 52 ? '48' : '96');
    const baseLx = (width - defaultMargin - defaultSize) - cornerRoi.x;
    const baseLy = (height - defaultMargin - defaultSize) - cornerRoi.y;
    for (let dy = -12; dy <= 12; dy += 2) {
      for (let dx = -12; dx <= 12; dx += 2) {
        const lx = baseLx + dx;
        const ly = baseLy + dy;
        const s = scoreTemplateMatch(meanRgba, cornerRoi.width, cornerRoi.height, lx, ly, defaultSize, alphaMap);
        if (!adaptiveSparkle || s.combined > adaptiveSparkle.combined) {
          adaptiveSparkle = {
            size: defaultSize,
            gx: cornerRoi.x + lx,
            gy: cornerRoi.y + ly,
            lx,
            ly,
            alphaMap,
            combined: s.combined,
            sMean: s
          };
        }
      }
    }
  }

  return (adaptiveSparkle && (!topSparkle || adaptiveSparkle.combined > topSparkle.combined))
    ? adaptiveSparkle
    : topSparkle;
}

/**
 * Analyze a video's bottom-right corner across sampled frames to determine:
 *  1) Whether a Gemini sparkle watermark is present (and its exact position/size/gain), OR
 *  2) Extract a custom temporal alpha matte for static semi-transparent watermarks (e.g. "Veo" text).
 */
export async function analyzeVideoWatermark(videoPath, probeInfo, options = {}) {
  const { width, height } = probeInfo;
  // Crop generous bottom-right corner covering both 96@192 and Veo text badges
  const cornerW = Math.min(width, Math.max(240, Math.round(width * 0.28)));
  const cornerH = Math.min(height, Math.max(180, Math.round(height * 0.24)));
  const cornerRoi = options.roi || {
    x: width - cornerW,
    y: height - cornerH,
    width: cornerW,
    height: cornerH
  };

  const targetCount = Math.min(options.sampleCount || 24, Math.max(6, Math.floor(Math.max(0.5, probeInfo.duration || 1) * 2)));
  const fastCount = Math.min(targetCount, 6);
  const { frames: fastFrames } = await sampleVideoFrames(videoPath, probeInfo, {
    sampleCount: fastCount,
    roi: cornerRoi
  });

  if (fastFrames.length === 0) {
    throw new Error('Could not decode sample frames from video.');
  }

  // Stage 1: Fast 6-frame check cuts large-video inspection seeks by ~3-4x when a clean Gemini sparkle is obvious
  const pxCount = cornerRoi.width * cornerRoi.height;
  let frames = fastFrames;
  let stats = computeTemporalFrameStats(frames, pxCount);
  let chosenSparkle = await matchPrimarySparkle(frames, stats.meanRgba, cornerRoi, width, height);

  if ((!chosenSparkle || chosenSparkle.combined < 0.56) && targetCount > fastCount) {
    // Stage 2: Extract additional evenly spaced frames only for faint sparkles or Veo custom temporal mattes
    const duration = Math.max(0.5, probeInfo.duration || 1);
    const extraTs = [];
    for (let i = 0; i < targetCount; i++) {
      if (i % Math.max(1, Math.round(targetCount / fastCount)) === 0 && extraTs.length + fastFrames.length >= targetCount) continue;
      const frac = (i + 0.5) / targetCount;
      extraTs.push(Math.min(Math.max(0.05, frac * duration), Math.max(0.05, duration - 0.1)));
    }
    const { frames: moreFrames } = await sampleVideoFrames(videoPath, probeInfo, {
      timestamps: extraTs.slice(0, Math.max(0, targetCount - fastFrames.length)),
      roi: cornerRoi
    });
    if (moreFrames.length > 0) {
      frames = [...fastFrames, ...moreFrames];
      stats = computeTemporalFrameStats(frames, pxCount);
      chosenSparkle = await matchPrimarySparkle(frames, stats.meanRgba, cornerRoi, width, height);
    }
  }

  const { meanRgba, stdMap, minLum, maxLum } = stats;

  if (chosenSparkle && chosenSparkle.combined >= 0.34) {
    // Evaluate opacity & residual on temporal mean (where moving background smooths out) + sampled frames
    const meanReport = analyzeAlphaGainAndResidual(
      meanRgba,
      cornerRoi.width,
      cornerRoi.height,
      chosenSparkle.lx,
      chosenSparkle.ly,
      chosenSparkle.size,
      chosenSparkle.alphaMap,
      255
    );
    const gains = [meanReport.alphaGain];
    let fallbackVotes = meanReport.needsInpaintFallback ? 1 : 0;
    const sampleStep = Math.max(1, Math.floor(frames.length / 5));
    let checks = 1;
    for (let idx = 0; idx < frames.length; idx += sampleStep) {
      const report = analyzeAlphaGainAndResidual(
        frames[idx],
        cornerRoi.width,
        cornerRoi.height,
        chosenSparkle.lx,
        chosenSparkle.ly,
        chosenSparkle.size,
        chosenSparkle.alphaMap,
        255
      );
      gains.push(report.alphaGain);
      if (report.needsInpaintFallback) fallbackVotes++;
      checks++;
    }
    gains.sort((a, b) => a - b);
    const alphaGain = gains[Math.floor(gains.length / 2)] || 1.0;
    const needsInpaintFallback = meanReport.peakAlpha > 0.70 || fallbackVotes > Math.ceil(checks / 2);

    const primaryEntry = {
      x: chosenSparkle.gx,
      y: chosenSparkle.gy,
      width: chosenSparkle.size,
      height: chosenSparkle.size,
      confidence: Number(chosenSparkle.combined.toFixed(4)),
      alphaMap: chosenSparkle.alphaMap,
      alphaGain,
      logoValue: 255,
      needsInpaintFallback
    };

    // Scan temporal mean corner for any secondary Gemini sparkles (e.g., double-watermarked videos)
    const detections = [primaryEntry];
    const multiCorner = await detectAllGeminiWatermarks(meanRgba, cornerRoi.width, cornerRoi.height, {
      minConfidence: 0.34,
      minSecondaryConfidence: 0.56
    });
    for (const det of multiCorner.detections) {
      const gx = cornerRoi.x + det.config.x;
      const gy = cornerRoi.y + det.config.y;
      const cxA = gx + det.config.width / 2;
      const cyA = gy + det.config.height / 2;
      const dup = detections.some((e) => {
        const cxB = e.x + e.width / 2;
        const cyB = e.y + e.height / 2;
        return Math.hypot(cxA - cxB, cyA - cyB) < 0.65 * Math.max(det.config.width, e.width);
      });
      if (!dup) {
        detections.push({
          x: gx,
          y: gy,
          width: det.config.width,
          height: det.config.height,
          confidence: det.confidence,
          alphaMap: det.alphaMap,
          alphaGain: det.config.alphaGain,
          logoValue: 255,
          needsInpaintFallback: det.needsInpaintFallback
        });
      }
    }

    const anyFallback = detections.some((d) => d.needsInpaintFallback);
    return {
      kind: anyFallback ? 'gemini-sparkle-opaque' : 'gemini-sparkle',
      recommendedMode: anyFallback ? 'sparkle-inpaint' : 'reverse-alpha',
      detected: true,
      count: detections.length,
      confidence: primaryEntry.confidence,
      region: {
        x: primaryEntry.x,
        y: primaryEntry.y,
        width: primaryEntry.width,
        height: primaryEntry.height
      },
      detections,
      alphaMap: chosenSparkle.alphaMap,
      alphaGain,
      logoValue: 255,
      previewRoi: cornerRoi,
      previewMeanRgba: meanRgba,
      frames
    };
  }

  // 2) Fallback: Temporal Static Semi-Transparent Watermark Extractor (e.g. "Veo" text / custom bug)
  const temporal = extractTemporalAlphaMatte(frames, meanRgba, stdMap, minLum, maxLum, cornerRoi);
  if (temporal && temporal.detected) {
    temporal.frames = frames;
    return temporal;
  }

  return {
    kind: 'none',
    detected: false,
    confidence: chosenSparkle ? Number(chosenSparkle.combined.toFixed(4)) : 0,
    region: {
      x: width - ((width > 1024 && height > 1024) ? 64 + 96 : 32 + 48),
      y: height - ((width > 1024 && height > 1024) ? 64 + 96 : 32 + 48),
      width: (width > 1024 && height > 1024) ? 96 : 48,
      height: (width > 1024 && height > 1024) ? 96 : 48
    },
    previewRoi: cornerRoi,
    previewMeanRgba: meanRgba,
    frames
  };
}

/**
 * Extracts per-pixel alpha matte of any static bright semi-transparent watermark
 * (e.g. Veo text badge) by comparing temporal mean & temporal dynamic range attenuation
 * inside the corner ROI against smooth local background estimation.
 */
export function extractTemporalAlphaMatte(frames, meanRgba, stdMap, minLum, maxLum, roi) {
  const w = roi.width;
  const h = roi.height;
  const pxCount = w * h;

  // Estimate background temporal std from outer 10px perimeter of ROI (where no logo sits)
  const borderStds = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < 10 || y < 10) {
        borderStds.push(stdMap[y * w + x]);
      }
    }
  }
  borderStds.sort((a, b) => a - b);
  const medianBgStd = borderStds[Math.floor(borderStds.length / 2)] || 0;

  // Smooth the temporal mean with a large radius box blur (r=11) to estimate smooth background
  const meanLum = new Float32Array(pxCount);
  for (let i = 0; i < pxCount; i++) {
    const j = i * 4;
    meanLum[i] = 0.2126 * meanRgba[j] + 0.7152 * meanRgba[j + 1] + 0.0722 * meanRgba[j + 2];
  }
  const smoothBg = boxBlur2D(meanLum, w, h, 12);

  // Estimate candidate bright watermark residual
  const rawAlpha = new Float32Array(pxCount);
  let activeCount = 0;
  let minX = w, minY = h, maxX = -1, maxY = -1;

  for (let y = 4; y < h - 4; y++) {
    for (let x = 4; x < w - 4; x++) {
      const i = y * w + x;
      const diff = meanLum[i] - smoothBg[i];
      if (diff <= 5.5) continue; // Ignore background noise

      // Alpha estimate from smooth residual: diff ≈ alpha * (255 - smoothBg)
      const denom = Math.max(25, 255 - smoothBg[i]);
      let aEst = Math.min(0.92, Math.max(0, diff / denom));

      // Refine with temporal variance attenuation when video background has motion
      if (medianBgStd > 8) {
        const stdAlpha = Math.max(0, Math.min(0.92, 1.0 - stdMap[i] / medianBgStd));
        aEst = 0.65 * aEst + 0.35 * stdAlpha;
      }

      if (aEst >= 0.05) {
        rawAlpha[i] = aEst;
        activeCount++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  // Filter isolated specks; require coherent watermark region (e.g. >= 40 pixels, bounded area)
  if (activeCount < 40 || activeCount > pxCount * 0.45 || maxX < minX) {
    return { detected: false };
  }

  // Pad bounding box slightly (4px) and crop tight alpha map
  const bx0 = Math.max(0, minX - 4);
  const by0 = Math.max(0, minY - 4);
  const bx1 = Math.min(w, maxX + 5);
  const by1 = Math.min(h, maxY + 5);
  const bw = bx1 - bx0;
  const bh = by1 - by0;

  const croppedAlpha = new Float32Array(bw * bh);
  let cleanedCount = 0;
  for (let row = 0; row < bh; row++) {
    for (let col = 0; col < bw; col++) {
      const gx = bx0 + col;
      const gy = by0 + row;
      // 3x3 morphological spike rejection
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx >= 0 && nx < w && ny >= 0 && ny < h && rawAlpha[ny * w + nx] >= 0.05) {
            neighbors++;
          }
        }
      }
      const val = neighbors >= 3 ? rawAlpha[gy * w + gx] : 0;
      croppedAlpha[row * bw + col] = val;
      if (val >= ALPHA_THRESHOLD) cleanedCount++;
    }
  }

  if (cleanedCount < 35) return { detected: false };

  return {
    kind: 'temporal-extracted',
    detected: true,
    confidence: Number(Math.min(0.95, 0.45 + cleanedCount / 1500).toFixed(4)),
    region: {
      x: roi.x + bx0,
      y: roi.y + by0,
      width: bw,
      height: bh
    },
    alphaMap: croppedAlpha,
    alphaGain: 1.0,
    logoValue: 255,
    previewRoi: roi,
    previewMeanRgba: meanRgba
  };
}

function boxBlur2D(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let cnt = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let k = x0; k <= x1; k++) {
        sum += src[y * w + k];
        cnt++;
      }
      tmp[y * w + x] = sum / cnt;
    }
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let cnt = 0;
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      for (let k = y0; k <= y1; k++) {
        sum += tmp[k * w + x];
        cnt++;
      }
      dst[y * w + x] = sum / cnt;
    }
  }
  return dst;
}
