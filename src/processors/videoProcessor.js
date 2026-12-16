import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  ALPHA_NOISE_FLOOR,
  ALPHA_THRESHOLD,
  MAX_ALPHA,
  getGeminiAlphaMap
} from '../core/alphaCatalog.js';
import { applyReverseAlpha } from '../core/reverseAlpha.js';
import { buildRectMask, buildSparkleMask, inpaintMaskedRegion } from '../core/inpaint.js';
import { analyzeVideoWatermark } from '../core/videoAlphaExtractor.js';
import { buildVideoEnhanceFilterSpec, enhanceImageRgba } from '../core/enhance.js';

/**
 * Probe video metadata via ffprobe (dimensions, fps, duration, codec, bitrate, color space).
 */
export function probeVideo(videoPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      videoPath
    ];
    const proc = spawn('ffprobe', args);
    const chunks = [];
    const errs = [];
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`ffprobe failed (${code}): ${Buffer.concat(errs).toString()}`));
      }
      try {
        const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const vStream = (json.streams || []).find((s) => s.codec_type === 'video');
        const aStream = (json.streams || []).find((s) => s.codec_type === 'audio');
        const sStream = (json.streams || []).find((s) => s.codec_type === 'subtitle');
        if (!vStream) return reject(new Error('No video stream found in file.'));

        const fps = parseFraction(vStream.avg_frame_rate) || parseFraction(vStream.r_frame_rate) || 30;
        const duration = Number(json.format?.duration || vStream.duration || 0);
        const nbFrames = Number(vStream.nb_frames) || Math.round(duration * fps);
        const bitRate = Number(vStream.bit_rate || json.format?.bit_rate || 0);

        // Handle rotation side-data (e.g. vertical 90/270 video)
        let width = Number(vStream.width);
        let height = Number(vStream.height);
        const sideRotation = extractRotation(vStream);
        if (Math.abs(sideRotation) === 90 || Math.abs(sideRotation) === 270) {
          [width, height] = [height, width];
        }

        resolve({
          width,
          height,
          fps: Number(fps.toFixed(4)),
          avgFrameRateRaw: (vStream.avg_frame_rate && !vStream.avg_frame_rate.startsWith('0/'))
            ? vStream.avg_frame_rate
            : (vStream.r_frame_rate || String(fps)),
          duration,
          nbFrames,
          codec: vStream.codec_name,
          pixFmt: vStream.pix_fmt || 'yuv420p',
          bitRate,
          sizeBytes: Number(json.format?.size || 0),
          colorSpace: vStream.color_space || null,
          colorPrimaries: vStream.color_primaries || null,
          colorTransfer: vStream.color_transfer || null,
          colorRange: vStream.color_range || null,
          hasAudio: Boolean(aStream),
          audioCodec: aStream?.codec_name || null,
          hasSubtitles: Boolean(sStream)
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Extract a single frame as PNG data URL (or buffer) at a timestamp for UI scrubbing & calibration.
 */
export function extractVideoFramePng(videoPath, timestampSec = 0) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-ss', Math.max(0, timestampSec).toFixed(3),
      '-i', videoPath,
      '-frames:v', '1',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      'pipe:1'
    ];
    const proc = spawn('ffmpeg', args);
    const chunks = [];
    const errs = [];
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (c) => errs.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`Frame extraction failed: ${Buffer.concat(errs).toString()}`));
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

/**
 * Process a video (including multi-hour 1080p/4K videos) via constant-memory FFmpeg streaming.
 *
 * qualityPreset:
 *  - 'visually-lossless': x264 CRF 14 (visually indistinguishable, preserved colors & copied audio)
 *  - 'hardware-fast': Apple VideoToolbox HEVC/H264 high-bitrate (ultra-fast on Apple Silicon for long videos)
 *  - 'lossless': x264 -qp 0 (or ffv1 for .mkv / prores_ks for .mov) - true mathematical zero loss
 *  - 'match-source': matches input codec at >=1.4x source bitrate
 */
export async function processVideoFile(inputPath, outputPath, options = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const signal = options.signal || null;

  onProgress({ phase: 'probing', percent: 2, message: 'Inspecting video streams and metadata...' });
  const probe = options.probe || await probeVideo(inputPath);

  const mode = options.mode || 'auto'; // 'auto' | 'reverse-alpha' | 'inpaint'
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-clean-'));

  try {
    let region;
    let alphaMap;
    let alphaGain = Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0;
    let logoValue = Number.isFinite(options.logoValue) ? options.logoValue : 255;
    let analysisSummary = null;
    let effectiveMode = mode;

    let analysisFrames = options.preAnalyzed?.frames || null;
    let multiDetections = null;
    if (mode === 'inpaint') {
      const box = resolveVideoBox(options, probe);
      region = box;
      effectiveMode = 'inpaint';
      analysisSummary = { kind: 'manual-inpaint', recommendedMode: 'inpaint', region };
    } else if (mode === 'sparkle-inpaint') {
      const size = Math.max(8, Math.round(options.logoSize || (probe.width > 1024 && probe.height > 1024 ? 96 : 48)));
      const variant = options.variant || (size <= 52 ? '48' : '96');
      alphaMap = await getGeminiAlphaMap(size, variant);
      const margin = size >= 80 ? 64 : 32;
      region = {
        x: Math.max(0, Math.min(probe.width - size, Math.round(options.x ?? (probe.width - margin - size)))),
        y: Math.max(0, Math.min(probe.height - size, Math.round(options.y ?? (probe.height - margin - size)))),
        width: size,
        height: size
      };
      effectiveMode = 'sparkle-inpaint';
      analysisSummary = { kind: 'manual-sparkle-inpaint', recommendedMode: 'sparkle-inpaint', region };
    } else if (mode === 'reverse-alpha' && options.x != null && options.y != null && options.logoSize) {
      const size = Math.max(8, Math.round(options.logoSize));
      const variant = options.variant || (size <= 52 ? '48' : '96');
      alphaMap = await getGeminiAlphaMap(size, variant);
      region = {
        x: Math.max(0, Math.min(probe.width - size, Math.round(options.x))),
        y: Math.max(0, Math.min(probe.height - size, Math.round(options.y))),
        width: size,
        height: size
      };
      effectiveMode = 'reverse-alpha';
      analysisSummary = { kind: 'manual-reverse-alpha', recommendedMode: 'reverse-alpha', region, alphaGain };
    } else {
      let analysis = options.preAnalyzed || null;
      if (!analysis) {
        onProgress({ phase: 'analyzing', percent: 6, message: 'Sampling frames to detect & calibrate watermark...' });
        analysis = await analyzeVideoWatermark(inputPath, probe, {
          sampleCount: options.sampleCount || 24,
          roi: options.searchRoi || null
        });
      }
      analysisFrames = analysis.frames || analysisFrames;
      analysisSummary = {
        kind: analysis.kind,
        recommendedMode: analysis.recommendedMode || 'reverse-alpha',
        detected: analysis.detected,
        confidence: analysis.confidence,
        region: analysis.region,
        alphaGain: analysis.alphaGain
      };

      if (analysis.detected && analysis.alphaMap) {
        multiDetections = (Array.isArray(analysis.detections) && analysis.detections.length > 0)
          ? analysis.detections
          : [{ ...analysis.region, alphaMap: analysis.alphaMap, alphaGain: analysis.alphaGain || 1.0, logoValue: analysis.logoValue ?? 255 }];
        region = unionVideoRegions(multiDetections);
        alphaMap = analysis.alphaMap;
        alphaGain = Number.isFinite(options.alphaGain) ? options.alphaGain : (analysis.alphaGain || 1.0);
        logoValue = analysis.logoValue ?? 255;
        effectiveMode = (mode === 'auto' && analysis.recommendedMode === 'sparkle-inpaint')
          ? 'sparkle-inpaint'
          : 'reverse-alpha';
      } else if (options.fallbackInpaint && options.x != null && options.y != null) {
        region = resolveVideoBox(options, probe);
        effectiveMode = 'inpaint';
      } else {
        const size = (probe.width > 1024 && probe.height > 1024) ? 96 : 48;
        const margin = size === 96 ? 64 : 32;
        alphaMap = await getGeminiAlphaMap(size, String(size));
        region = {
          x: Math.max(0, probe.width - margin - size),
          y: Math.max(0, probe.height - margin - size),
          width: size,
          height: size
        };
        effectiveMode = 'reverse-alpha';
      }
    }

    // Align ROI to even pixel coordinates (critical for yuv420p 2x2 chroma preservation!)
    const aligned = alignEvenRoi(region, probe.width, probe.height);

    // Optional time range gating e.g. [{ startSec: 0, endSec: 12 }]
    const enableExpr = buildEnableExpr(options.timeRanges);

    const inputArgs = ['-hide_banner', '-y', '-i', inputPath];
    const { cleanAlphaFmt, overlayFmt } = resolveOverlayFormat(probe.pixFmt);
    let filterComplex;

    if (effectiveMode === 'inpaint' || effectiveMode === 'sparkle-inpaint') {
      // Pad ROI by 12px around mask so harmonic inpainting has clean surrounding texture
      const pad = 12;
      const padded = alignEvenRoi({
        x: Math.max(0, aligned.x - pad),
        y: Math.max(0, aligned.y - pad),
        width: Math.min(probe.width - Math.max(0, aligned.x - pad), aligned.width + pad * 2),
        height: Math.min(probe.height - Math.max(0, aligned.y - pad), aligned.height + pad * 2)
      }, probe.width, probe.height);

      // Build tight local mask inside padded ROI (combining all detected sparkle silhouettes if multiple)
      let localMaskInfo;
      if (effectiveMode === 'sparkle-inpaint' && (multiDetections || alphaMap)) {
        const list = multiDetections || [{ ...region, alphaMap }];
        const combinedMask = new Uint8Array(padded.width * padded.height);
        let minX = padded.width, minY = padded.height, maxX = -1, maxY = -1;
        for (const item of list) {
          if (!item.alphaMap) continue;
          const loc = { x: item.x - padded.x, y: item.y - padded.y, width: item.width, height: item.height };
          const sub = buildSparkleMask(padded.width, padded.height, loc, item.alphaMap, { dilatePx: options.dilatePx ?? 2 });
          for (let i = 0; i < combinedMask.length; i++) {
            if (sub.mask[i]) combinedMask[i] = 1;
          }
          if (sub.bounds.x < minX) minX = sub.bounds.x;
          if (sub.bounds.y < minY) minY = sub.bounds.y;
          if (sub.bounds.x + sub.bounds.width > maxX) maxX = sub.bounds.x + sub.bounds.width;
          if (sub.bounds.y + sub.bounds.height > maxY) maxY = sub.bounds.y + sub.bounds.height;
        }
        localMaskInfo = {
          mask: combinedMask,
          bounds: maxX > minX
            ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
            : { x: region.x - padded.x, y: region.y - padded.y, width: region.width, height: region.height }
        };
      } else {
        const localRegion = {
          x: region.x - padded.x,
          y: region.y - padded.y,
          width: region.width,
          height: region.height
        };
        localMaskInfo = {
          mask: buildRectMask(padded.width, padded.height, localRegion),
          bounds: { ...localRegion }
        };
      }

      const maskPngPath = path.join(tmpDir, 'inpaint_mask.png');
      const cleanRoiPath = path.join(tmpDir, 'clean_roi.mkv');
      await writeLocalMaskPng(maskPngPath, padded.width, padded.height, localMaskInfo.mask);

      // Stage 1: Constant-memory tight-ROI inpaint across every frame into lossless UtVideo ROI file
      await runStage1RoiInpaint(
        inputPath,
        cleanRoiPath,
        probe,
        padded,
        localMaskInfo.mask,
        localMaskInfo.bounds,
        onProgress,
        signal
      );

      inputArgs.push('-i', cleanRoiPath, '-i', maskPngPath);
      const overlayOpts = enableExpr
        ? `x=${padded.x}:y=${padded.y}:format=${overlayFmt}:ts_sync_mode=nearest:eof_action=repeat:enable='${enableExpr}'`
        : `x=${padded.x}:y=${padded.y}:format=${overlayFmt}:ts_sync_mode=nearest:eof_action=repeat`;

      filterComplex =
        `[1:v]format=gbrp[roi_rgb];` +
        `[2:v]format=gray[bmask];` +
        `[roi_rgb][bmask]alphamerge=eof_action=repeat,format=${cleanAlphaFmt}[clean_rgba];` +
        `[0:v][clean_rgba]overlay=${overlayOpts}[vout]`;
    } else {
      // Reverse alpha blending inside FFmpeg C/SIMD LUT2 (zero full-frame IPC, bit-exact outside mask!)
      const alphaPngPath = path.join(tmpDir, 'alpha_baked.png');
      const maskPngPath = path.join(tmpDir, 'mask_binary.png');
      await writeBakedAlphaAndMaskPngs(
        alphaPngPath,
        maskPngPath,
        aligned,
        multiDetections || [{ ...region, alphaMap, alphaGain }]
      );

      inputArgs.push('-i', alphaPngPath, '-i', maskPngPath);

      const L = Math.max(0, Math.min(255, Math.round(logoValue)));
      const lutExpr = `if(lt(y,1),x,clip((255*x-y*${L})/max(255-y,1),0,255))`;
      const overlayOpts = enableExpr
        ? `x=${aligned.x}:y=${aligned.y}:format=${overlayFmt}:eof_action=repeat:enable='${enableExpr}'`
        : `x=${aligned.x}:y=${aligned.y}:format=${overlayFmt}:eof_action=repeat`;

      // [main] never leaves native YUV; only pixels with mask=255 inside ROI are converted & blended!
      filterComplex =
        `[0:v]split[main][crop_in];` +
        `[crop_in]crop=${aligned.width}:${aligned.height}:${aligned.x}:${aligned.y},format=gbrp[roi];` +
        `[1:v]format=gbrp[amap];` +
        `[roi][amap]lut2=c0='${lutExpr}':c1='${lutExpr}':c2='${lutExpr}':eof_action=repeat[dewatermarked];` +
        `[2:v]format=gray[bmask];` +
        `[dewatermarked][bmask]alphamerge=eof_action=repeat,format=${cleanAlphaFmt}[clean_rgba];` +
        `[main][clean_rgba]overlay=${overlayOpts}[vout]`;
    }

    const enhanceSpec = buildVideoEnhanceFilterSpec(
      analysisFrames,
      Math.max(1, Math.round(probe.width * 0.28)),
      Math.max(1, Math.round(probe.height * 0.24)),
      {
        autoEnhance: options.autoEnhance !== false,
        enhanceStrength: options.enhanceStrength ?? (options.autoEnhance === false ? 'off' : 'balanced')
      }
    );

    const outVideoPad = enhanceSpec ? '[vfinal]' : '[vout]';
    if (enhanceSpec) {
      filterComplex += `;[vout]${enhanceSpec.filterStr}[vfinal]`;
    }

    const encoderArgs = buildEncoderArgs(probe, outputPath, options.qualityPreset || 'visually-lossless');
    const colorArgs = buildColorMetadataArgs(probe);
    const streamMapArgs = [
      '-map', outVideoPad,
      '-map', '0:a?',
      '-map', '0:s?',
      '-c:a', 'copy',
      '-c:s', 'copy',
      '-map_metadata', '0'
    ];

    const ffmpegArgs = [
      ...inputArgs,
      '-filter_complex', filterComplex,
      ...streamMapArgs,
      ...encoderArgs,
      ...colorArgs,
      '-progress', 'pipe:1',
      '-nostats',
      outputPath
    ];

    const basePct = (effectiveMode === 'inpaint' || effectiveMode === 'sparkle-inpaint') ? 48 : 10;
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    onProgress({
      phase: 'encoding',
      percent: basePct,
      message: `Streaming video frames (${probe.width}x${probe.height} @ ${probe.fps} fps)...`
    });

    const stats = await runFfmpegWithProgress(ffmpegArgs, probe, onProgress, signal, basePct);
    const outStat = await fs.stat(outputPath);

    onProgress({ phase: 'done', percent: 100, message: 'Completed without reducing outside-ROI quality.' });

    return {
      outputPath,
      probe,
      effectiveMode,
      region,
      alignedRegion: aligned,
      analysisSummary,
      qualityPreset: options.qualityPreset || 'visually-lossless',
      enhanced: Boolean(enhanceSpec),
      enhanceSpec,
      outputBytes: outStat.size,
      stats
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Generates an aligned alpha PNG and binary mask PNG for FFmpeg's lut2 + alphamerge pipeline.
 */
async function writeBakedAlphaAndMaskPngs(alphaPngPath, maskPngPath, aligned, regionsList) {
  const { width: aw, height: ah } = aligned;
  const alphaBuf = Buffer.alloc(aw * ah * 3, 0);
  const maskBuf = Buffer.alloc(aw * ah, 0);

  for (const item of regionsList) {
    if (!item?.alphaMap) continue;
    const gain = item.alphaGain ?? 1.0;
    for (let row = 0; row < item.height; row++) {
      const ay = item.y + row - aligned.y;
      if (ay < 0 || ay >= ah) continue;
      for (let col = 0; col < item.width; col++) {
        const ax = item.x + col - aligned.x;
        if (ax < 0 || ax >= aw) continue;

        const rawAlpha = Math.abs(item.alphaMap[row * item.width + col]);
        const signalAlpha = Math.max(0, rawAlpha - ALPHA_NOISE_FLOOR) * gain;
        if (signalAlpha < ALPHA_THRESHOLD) continue;

        const alpha = Math.min(rawAlpha * gain, MAX_ALPHA);
        const byteVal = Math.max(1, Math.min(252, Math.round(alpha * 255)));

        const pIdx = ay * aw + ax;
        if (byteVal > alphaBuf[pIdx * 3]) {
          alphaBuf[pIdx * 3] = byteVal;
          alphaBuf[pIdx * 3 + 1] = byteVal;
          alphaBuf[pIdx * 3 + 2] = byteVal;
        }
        maskBuf[pIdx] = 255;
      }
    }
  }

  await sharp(alphaBuf, { raw: { width: aw, height: ah, channels: 3 } }).png().toFile(alphaPngPath);
  await sharp(maskBuf, { raw: { width: aw, height: ah, channels: 1 } }).png().toFile(maskPngPath);
}

function unionVideoRegions(regions) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of regions) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

async function writeLocalMaskPng(maskPath, width, height, mask) {
  const buf = Buffer.alloc(width * height, 0);
  for (let i = 0; i < buf.length; i++) {
    if (mask[i]) buf[i] = 255;
  }
  await sharp(buf, { raw: { width, height, channels: 1 } }).png().toFile(maskPath);
}

/**
 * Stage 1 of tight-silhouette inpainting for long videos:
 * Streams ONLY the small padded ROI crop (~72x72) from FFmpeg -> Node harmonic solver -> lossless UtVideo ROI clip.
 * Constant bounded RAM regardless of video length.
 */
function runStage1RoiInpaint(inputPath, cleanRoiPath, probe, padded, localMask, localBounds, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const fpsStr = probe.avgFrameRateRaw || String(probe.fps || 30);
    const frameBytes = padded.width * padded.height * 4;
    const totalFrames = Math.max(1, probe.nbFrames || Math.round((probe.duration || 1) * (probe.fps || 30)));

    const decArgs = [
      '-hide_banner', '-loglevel', 'error',
      '-i', inputPath,
      '-vf', `crop=${padded.width}:${padded.height}:${padded.x}:${padded.y},format=rgba`,
      '-fps_mode', 'cfr',
      '-r', fpsStr,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      'pipe:1'
    ];
    const encArgs = [
      '-hide_banner', '-loglevel', 'error',
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${padded.width}x${padded.height}`,
      '-r', fpsStr,
      '-i', 'pipe:0',
      '-c:v', 'utvideo',
      '-pix_fmt', 'gbrp',
      cleanRoiPath
    ];

    const decProc = spawn('ffmpeg', decArgs);
    const encProc = spawn('ffmpeg', encArgs);

    let aborted = false;
    let settled = false;
    let decEnded = false;
    let writingPaused = false;
    let leftover = Buffer.alloc(0);
    let frameCount = 0;
    let encStderr = '';
    let decStderr = '';

    const cleanup = (err) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) {
        decProc.kill('SIGTERM');
        encProc.kill('SIGTERM');
        reject(err);
      } else {
        resolve({ framesCleaned: frameCount });
      }
    };

    const onAbort = () => {
      aborted = true;
      cleanup(new Error('Job cancelled by user.'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const pumpFrames = () => {
      if (aborted || settled || writingPaused) return;
      while (leftover.length >= frameBytes) {
        const frameBuf = Buffer.from(leftover.subarray(0, frameBytes));
        leftover = leftover.subarray(frameBytes);

        const rgba = new Uint8ClampedArray(frameBuf.buffer, frameBuf.byteOffset, frameBytes);
        inpaintMaskedRegion(rgba, padded.width, padded.height, localMask, localBounds, { iterations: 40 });
        frameCount++;

        if (frameCount % 30 === 0 || frameCount === totalFrames) {
          const pct = Math.min(48, Math.round(10 + (frameCount / totalFrames) * 38));
          onProgress({
            phase: 'inpainting-roi',
            percent: pct,
            frame: frameCount,
            totalFrames,
            message: `Cleaning watermark silhouette frame ${frameCount}/${totalFrames}...`
          });
        }

        const ok = encProc.stdin.write(frameBuf);
        if (!ok) {
          writingPaused = true;
          decProc.stdout.pause();
          encProc.stdin.once('drain', () => {
            writingPaused = false;
            if (!aborted && !settled) {
              pumpFrames();
              if (!decEnded && !writingPaused) decProc.stdout.resume();
            }
          });
          return;
        }
      }
      if (decEnded && leftover.length < frameBytes) {
        encProc.stdin.end();
      }
    };

    decProc.stderr.on('data', (d) => (decStderr += d.toString()));
    encProc.stderr.on('data', (d) => (encStderr += d.toString()));

    decProc.stdout.on('data', (chunk) => {
      if (aborted || settled) return;
      leftover = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
      pumpFrames();
    });

    decProc.stdout.on('end', () => {
      decEnded = true;
      pumpFrames();
    });

    decProc.on('error', cleanup);
    encProc.on('error', cleanup);

    decProc.on('close', (code) => {
      if (code !== 0 && !aborted && !settled) {
        cleanup(new Error(`Stage 1 decode exited ${code}: ${decStderr.slice(-300)}`));
      }
    });

    encProc.on('close', (code) => {
      if (aborted || settled) return;
      if (code !== 0) {
        cleanup(new Error(`Stage 1 ROI encode exited ${code}: ${encStderr.slice(-300)}`));
      } else {
        cleanup(null);
      }
    });
  });
}

/**
 * Generates an 8-bit grayscale mask PNG for FFmpeg's removelogo filter inside a padded ROI.
 */
async function writeRemoveLogoMaskPng(maskPath, padded, region) {
  const { width: pw, height: ph } = padded;
  const buf = Buffer.alloc(pw * ph, 0);
  for (let row = 0; row < region.height; row++) {
    const py = region.y + row - padded.y;
    if (py < 0 || py >= ph) continue;
    for (let col = 0; col < region.width; col++) {
      const px = region.x + col - padded.x;
      if (px < 0 || px >= pw) continue;
      buf[py * pw + px] = 255;
    }
  }
  await sharp(buf, { raw: { width: pw, height: ph, channels: 1 } }).png().toFile(maskPath);
}

function buildEncoderArgs(probe, outputPath, preset) {
  const ext = path.extname(outputPath).toLowerCase();
  const is10Bit = /10le|p010/.test(probe.pixFmt || '');
  const pixFmt = is10Bit ? 'yuv420p10le' : 'yuv420p';
  const faststart = (ext === '.mp4' || ext === '.mov' || ext === '.m4v') ? ['-movflags', '+faststart'] : [];

  if (preset === 'lossless') {
    if (ext === '.mkv') {
      return ['-c:v', 'ffv1', '-level', '3', '-g', '1', '-pix_fmt', probe.pixFmt || 'yuv420p'];
    }
    if (ext === '.mov') {
      return ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le', ...faststart];
    }
    return ['-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...faststart];
  }

  if (preset === 'hardware-fast') {
    // High-bitrate Apple Silicon VideoToolbox encoding (150-400+ fps on M-series)
    const minRate = probe.width >= 3840 ? 45_000_000 : probe.width >= 1920 ? 18_000_000 : 10_000_000;
    const targetBps = Math.max(minRate, Math.round((probe.bitRate || 0) * 1.45));
    const useHevc = probe.codec === 'hevc' || probe.codec === 'h265' || is10Bit;
    if (useHevc) {
      return [
        '-c:v', 'hevc_videotoolbox',
        '-b:v', String(targetBps),
        '-spatial_aq', '1',
        '-tag:v', 'hvc1',
        '-pix_fmt', is10Bit ? 'p010le' : 'yuv420p',
        ...faststart
      ];
    }
    return [
      '-c:v', 'h264_videotoolbox',
      '-profile:v', 'high',
      '-b:v', String(targetBps),
      '-spatial_aq', '1',
      '-pix_fmt', 'yuv420p',
      ...faststart
    ];
  }

  if (preset === 'match-source') {
    if (probe.codec === 'hevc' || probe.codec === 'h265') {
      return [
        '-c:v', 'libx265',
        '-crf', '15',
        '-preset', 'medium',
        '-tag:v', 'hvc1',
        '-pix_fmt', pixFmt,
        ...faststart
      ];
    }
    return [
      '-c:v', 'libx264',
      '-crf', '14',
      '-preset', 'medium',
      '-pix_fmt', 'yuv420p',
      ...faststart
    ];
  }

  // Default: 'visually-lossless'
  if (probe.codec === 'hevc' || is10Bit) {
    return [
      '-c:v', 'libx265',
      '-crf', '15',
      '-preset', 'medium',
      '-tag:v', 'hvc1',
      '-pix_fmt', pixFmt,
      ...faststart
    ];
  }
  return [
    '-c:v', 'libx264',
    '-crf', '14',
    '-preset', 'medium',
    '-pix_fmt', 'yuv420p',
    ...faststart
  ];
}

function buildColorMetadataArgs(probe) {
  const args = [];
  if (probe.colorRange && probe.colorRange !== 'unknown') args.push('-color_range', probe.colorRange);
  if (probe.colorPrimaries && probe.colorPrimaries !== 'unknown') args.push('-color_primaries', probe.colorPrimaries);
  if (probe.colorTransfer && probe.colorTransfer !== 'unknown') args.push('-color_trc', probe.colorTransfer);
  if (probe.colorSpace && probe.colorSpace !== 'unknown') args.push('-colorspace', probe.colorSpace);
  return args;
}

function runFfmpegWithProgress(args, probe, onProgress, signal, basePct = 10) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args);
    const stderrTail = [];
    let progressBuf = '';
    const current = {};
    const startedAt = Date.now();
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      proc.kill('SIGTERM');
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    proc.stdout.on('data', (chunk) => {
      progressBuf += chunk.toString('utf8');
      const lines = progressBuf.split('\n');
      progressBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const key = line.slice(0, eq);
        const val = line.slice(eq + 1);
        current[key] = val;

        if (key === 'progress') {
          const outTimeSec = Number(current.out_time_us || 0) / 1_000_000;
          const duration = Math.max(0.1, probe.duration || 1);
          const ratio = Math.min(0.99, Math.max(0, outTimeSec / duration));
          const percent = Math.min(99, Math.max(basePct, Math.round(basePct + ratio * (99 - basePct))));
          const elapsedSec = (Date.now() - startedAt) / 1000;
          const etaSec = ratio > 0.02 ? Math.max(0, Math.round(elapsedSec * (1 - ratio) / ratio)) : null;

          onProgress({
            phase: 'encoding',
            percent,
            frame: Number(current.frame || 0),
            totalFrames: probe.nbFrames || 0,
            fps: Number(current.fps || 0),
            speed: current.speed || '',
            outTimeSec: Number(outTimeSec.toFixed(1)),
            durationSec: Number(duration.toFixed(1)),
            etaSec,
            message: `Processing frame ${current.frame || 0}${probe.nbFrames ? '/' + probe.nbFrames : ''} (${current.speed || '...'})`
          });
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrTail.push(chunk.toString('utf8'));
      if (stderrTail.length > 30) stderrTail.shift();
    });

    proc.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) return reject(new Error('Job cancelled by user.'));
      if (code !== 0) {
        return reject(new Error(`FFmpeg exited with code ${code}: ${stderrTail.join('').slice(-600)}`));
      }
      resolve({
        elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        framesProcessed: Number(current.frame || probe.nbFrames || 0),
        avgSpeed: current.speed || ''
      });
    });
  });
}

function resolveOverlayFormat(pixFmt = 'yuv420p') {
  if (/yuv420p10|p010/.test(pixFmt)) return { cleanAlphaFmt: 'yuva420p10le', overlayFmt: 'yuv420p10' };
  if (/yuv422p10|p210/.test(pixFmt)) return { cleanAlphaFmt: 'yuva422p10le', overlayFmt: 'yuv422p10' };
  if (/yuv422/.test(pixFmt)) return { cleanAlphaFmt: 'yuva422p', overlayFmt: 'yuv422' };
  if (/yuv444p10/.test(pixFmt)) return { cleanAlphaFmt: 'yuva444p10le', overlayFmt: 'yuv444p10' };
  if (/yuv444/.test(pixFmt)) return { cleanAlphaFmt: 'yuva444p', overlayFmt: 'yuv444' };
  if (/rgb|gbr/.test(pixFmt)) return { cleanAlphaFmt: 'gbrap', overlayFmt: 'gbrp' };
  return { cleanAlphaFmt: 'yuva420p', overlayFmt: 'yuv420' };
}

function alignEvenRoi(region, maxW, maxH) {
  const x0 = Math.max(0, Math.floor(region.x) & ~1);
  const y0 = Math.max(0, Math.floor(region.y) & ~1);
  let w = Math.ceil(region.x + region.width) - x0;
  let h = Math.ceil(region.y + region.height) - y0;
  if (w & 1) w++;
  if (h & 1) h++;
  w = Math.min(maxW - x0, Math.max(2, w));
  h = Math.min(maxH - y0, Math.max(2, h));
  if (w & 1) w = Math.max(2, w - 1);
  if (h & 1) h = Math.max(2, h - 1);
  return { x: x0, y: y0, width: w, height: h };
}

function resolveVideoBox(options, probe) {
  const size = options.logoSize || (probe.width > 1024 && probe.height > 1024 ? 96 : 48);
  const margin = size >= 80 ? 64 : 32;
  const x = Math.max(0, Math.round(options.x ?? (probe.width - margin - size)));
  const y = Math.max(0, Math.round(options.y ?? (probe.height - margin - size)));
  const w = Math.min(probe.width - x, Math.max(4, Math.round(options.width ?? size)));
  const h = Math.min(probe.height - y, Math.max(4, Math.round(options.height ?? size)));
  return { x, y, width: w, height: h };
}

function buildEnableExpr(timeRanges) {
  if (!Array.isArray(timeRanges) || timeRanges.length === 0) return null;
  const parts = timeRanges
    .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec)
    .map((r) => `between(t,${Number(r.startSec).toFixed(3)},${Number(r.endSec).toFixed(3)})`);
  return parts.length > 0 ? parts.join('+') : null;
}

function escapeFilterPath(p) {
  return p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function parseFraction(str) {
  if (!str || !str.includes('/')) return Number(str) || 0;
  const [n, d] = str.split('/').map(Number);
  return d ? n / d : 0;
}

function extractRotation(stream) {
  for (const sd of stream.side_data_list || []) {
    if (Number.isFinite(Number(sd.rotation))) return Number(sd.rotation);
  }
  return Number(stream.tags?.rotate || 0);
}

/**
 * Generate a fast single-frame preview (full frame + zoomed ROI before/after) at timestampSec.
 */
export async function generateVideoPreviewPair(videoPath, probe, timestampSec = 0, options = {}) {
  const pngBuf = await extractVideoFramePng(videoPath, timestampSec);
  const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const width = info.width;
  const height = info.height;
  let working = new Uint8ClampedArray(data);

  const mode = options.mode || 'reverse-alpha';
  let region;

  if (mode === 'inpaint') {
    region = resolveVideoBox(options, probe || { width, height });
    const mask = buildRectMask(width, height, region);
    inpaintMaskedRegion(working, width, height, mask, region, { iterations: 48 });
  } else if (Array.isArray(options.detections) && options.detections.length > 0 && (mode === 'sparkle-inpaint' || mode === 'auto' || mode === 'reverse-alpha')) {
    for (const det of options.detections) {
      if (!det.alphaMap) continue;
      if (mode === 'sparkle-inpaint' || (mode === 'auto' && det.needsInpaintFallback)) {
        const { mask, bounds } = buildSparkleMask(width, height, det, det.alphaMap, { dilatePx: options.dilatePx ?? 2 });
        inpaintMaskedRegion(working, width, height, mask, bounds, { iterations: 48 });
      } else {
        applyReverseAlpha(working, width, height, det, det.alphaMap, {
          alphaGain: det.alphaGain ?? 1.0,
          logoValue: det.logoValue ?? 255
        });
      }
    }
    region = unionVideoRegions(options.detections);
  } else if (mode === 'sparkle-inpaint') {
    const size = Math.max(8, Math.round(options.logoSize || ((width > 1024 && height > 1024) ? 96 : 48)));
    const rw = Math.max(4, Math.round(options.width || size));
    const rh = Math.max(4, Math.round(options.height || size));
    const margin = size >= 80 ? 64 : 32;
    const x = Math.max(0, Math.min(width - rw, Math.round(options.x ?? (width - margin - rw))));
    const y = Math.max(0, Math.min(height - rh, Math.round(options.y ?? (height - margin - rh))));
    region = { x, y, width: rw, height: rh };
    const alphaMap = options.alphaMap || await getGeminiAlphaMap(size, options.variant || (size <= 52 ? '48' : '96'));
    const { mask, bounds } = buildSparkleMask(width, height, region, alphaMap, { dilatePx: options.dilatePx ?? 2 });
    inpaintMaskedRegion(working, width, height, mask, bounds, { iterations: 48 });
  } else {
    const size = Math.max(8, Math.round(options.logoSize || ((width > 1024 && height > 1024) ? 96 : 48)));
    const rw = Math.max(4, Math.round(options.width || size));
    const rh = Math.max(4, Math.round(options.height || size));
    const margin = size >= 80 ? 64 : 32;
    const x = Math.max(0, Math.min(width - rw, Math.round(options.x ?? (width - margin - rw))));
    const y = Math.max(0, Math.min(height - rh, Math.round(options.y ?? (height - margin - rh))));
    region = { x, y, width: rw, height: rh };
    const alphaMap = options.alphaMap || await getGeminiAlphaMap(size, options.variant || (size <= 52 ? '48' : '96'));
    applyReverseAlpha(working, width, height, region, alphaMap, {
      alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
      logoValue: options.logoValue ?? 255
    });
  }

  const enh = await enhanceImageRgba(working, width, height, {
    autoEnhance: options.autoEnhance !== false,
    enhanceStrength: options.enhanceStrength ?? (options.autoEnhance === false ? 'off' : 'balanced'),
    upscale: false
  });
  working = enh.rgba;

  const pad = 28;
  const cx = Math.max(0, region.x - pad);
  const cy = Math.max(0, region.y - pad);
  const cw = Math.min(width - cx, region.width + pad * 2);
  const ch = Math.min(height - cy, region.height + pad * 2);

  const beforeRaw = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const afterRaw = Buffer.from(working.buffer, working.byteOffset, working.byteLength);

  const [beforePng, afterPng, fullAfterPng] = await Promise.all([
    sharp(beforeRaw, { raw: { width, height, channels: 4 } })
      .extract({ left: cx, top: cy, width: cw, height: ch })
      .png()
      .toBuffer(),
    sharp(afterRaw, { raw: { width, height, channels: 4 } })
      .extract({ left: cx, top: cy, width: cw, height: ch })
      .png()
      .toBuffer(),
    sharp(afterRaw, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer()
  ]);

  const frameUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
  return {
    width,
    height,
    timestampSec,
    region,
    cropBox: { x: cx, y: cy, width: cw, height: ch },
    frameDataUrl: frameUrl,
    fullBeforeDataUrl: frameUrl,
    fullAfterDataUrl: `data:image/png;base64,${fullAfterPng.toString('base64')}`,
    beforeDataUrl: `data:image/png;base64,${beforePng.toString('base64')}`,
    afterDataUrl: `data:image/png;base64,${afterPng.toString('base64')}`
  };
}

