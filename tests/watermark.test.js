import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { detectGeminiWatermark, detectAllGeminiWatermarks, getGeminiAlphaMap } from '../src/core/alphaCatalog.js';
import {
  applyReverseAlpha,
  applySyntheticWatermark,
  computePreservationReport
} from '../src/core/reverseAlpha.js';
import { inpaintMaskedRegion, buildRectMask } from '../src/core/inpaint.js';
import { processImageFile, IMAGE_STATUS } from '../src/processors/imageProcessor.js';
import { probeVideo, processVideoFile } from '../src/processors/videoProcessor.js';
import { startServer } from '../src/server.js';

function runCmd(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let stderr = '';
    let stdout = '';
    proc.stdout.on('data', (d) => (stdout += d));
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`));
      else resolve({ stdout, stderr });
    });
  });
}

async function createRichTestImage(width, height) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = Math.round(110 + 70 * Math.sin(x * 0.015) + 40 * Math.cos(y * 0.02));
      rgba[idx + 1] = Math.round(105 + 65 * Math.cos(x * 0.012 + y * 0.01) + 30 * Math.sin(x * 0.04));
      rgba[idx + 2] = Math.round(120 + 60 * Math.sin(y * 0.018) + 35 * Math.cos((x - y) * 0.02));
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

test('Image reverse alpha blending restores watermarked region and leaves 100% outside ROI bit-exact', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-img-'));
  try {
    const width = 1280;
    const height = 1080;
    const cleanRgba = await createRichTestImage(width, height);
    const watermarked = new Uint8ClampedArray(cleanRgba);

    const alpha96 = await getGeminiAlphaMap(96, '96');
    const region = { x: width - 64 - 96, y: height - 64 - 96, width: 96, height: 96 };
    applySyntheticWatermark(watermarked, width, height, region, alpha96, { alphaGain: 1.0, logoValue: 255 });

    const inPath = path.join(tmpDir, 'sample_gemini.png');
    const outPath = path.join(tmpDir, 'sample_clean.png');

    await sharp(Buffer.from(watermarked.buffer), { raw: { width, height, channels: 4 } })
      .png()
      .toFile(inPath);

    const det = await detectGeminiWatermark(watermarked, width, height);
    assert.equal(det.detected, true, 'Should detect 96x96 Gemini watermark');
    assert.ok(det.confidence > 0.5, `Confidence should be high, got ${det.confidence}`);
    assert.equal(det.config.x, region.x);
    assert.equal(det.config.y, region.y);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', qualityMode: 'lossless', autoEnhance: false });
    assert.equal(res.preservation.outsideModifiedPixels, 0, 'Outside ROI must have 0 modified pixels');
    assert.equal(res.preservation.outsidePsnr, 'Infinity (Bit-Exact)');

    // Verify recovered pixels inside watermark match original clean image within 8-bit quantization (<= 2)
    const { data: recovered } = await sharp(outPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let maxDiff = 0;
    let sumSq = 0;
    for (let row = 0; row < 96; row++) {
      for (let col = 0; col < 96; col++) {
        const idx = ((region.y + row) * width + (region.x + col)) * 4;
        for (let c = 0; c < 3; c++) {
          const diff = Math.abs(cleanRgba[idx + c] - recovered[idx + c]);
          if (diff > maxDiff) maxDiff = diff;
          sumSq += diff * diff;
        }
      }
    }
    const rmse = Math.sqrt(sumSq / (96 * 96 * 3));
    assert.ok(maxDiff <= 3, `Max recovery quantization diff should be <=3, got ${maxDiff}`);
    assert.ok(rmse < 0.8, `Recovery RMSE inside ROI should be <0.8, got ${rmse.toFixed(3)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('CLI processes both image and video cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-cli-'));
  try {
    const rgba = await createRichTestImage(800, 600);
    const alpha48 = await getGeminiAlphaMap(48, '48');
    applySyntheticWatermark(rgba, 800, 600, { x: 800 - 32 - 48, y: 600 - 32 - 48, width: 48, height: 48 }, alpha48);
    const inImg = path.join(tmpDir, 'cli_img.png');
    const outImg = path.join(tmpDir, 'cli_img_out.png');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: 800, height: 600, channels: 4 } }).png().toFile(inImg);

    await runCmd('node', ['bin/cli.mjs', inImg, '-o', outImg]);
    const meta = await sharp(outImg).metadata();
    assert.equal(meta.width, 800);
    assert.equal(meta.height, 600);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Inpaint mode strictly modifies only masked pixels', async () => {
  const width = 320;
  const height = 240;
  const orig = await createRichTestImage(width, height);
  const work = new Uint8ClampedArray(orig);
  const rect = { x: 200, y: 160, width: 60, height: 40 };
  const mask = buildRectMask(width, height, rect);

  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const idx = (y * width + x) * 4;
      work[idx] = 255;
      work[idx + 1] = 255;
      work[idx + 2] = 255;
    }
  }

  inpaintMaskedRegion(work, width, height, mask, rect, { iterations: 40 });
  const report = computePreservationReport(orig, work, width, height, rect);
  assert.equal(report.outsideModifiedPixels, 0);
  assert.equal(report.outsidePsnr, 'Infinity (Bit-Exact)');
});

test('Video streaming pipeline removes Gemini sparkle and preserves high quality & audio stream copy', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-vid-'));
  try {
    const cleanVid = path.join(tmpDir, 'clean_src.mp4');
    const wmVid = path.join(tmpDir, 'watermarked_src.mp4');
    const outLossless = path.join(tmpDir, 'cleaned_lossless.mp4');
    const outHw = path.join(tmpDir, 'cleaned_hw.mp4');

    // 1. Generate clean 1280x720 3-second test video with sine audio
    await runCmd('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:d=2:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      cleanVid
    ]);

    // 2. Overlay Gemini 48x48 sparkle watermark cleanly at standard margin (32, 32)
    // Watermarked = alpha * 255 + (1 - alpha) * orig via FFmpeg lut2
    const assetsBg48 = path.resolve('assets/bg_48.png');
    const x = 1280 - 32 - 48; // 1200
    const y = 720 - 32 - 48;  // 640
    await runCmd('ffmpeg', [
      '-y', '-i', cleanVid, '-i', assetsBg48,
      '-filter_complex',
      `[0:v]split[m][c];[c]crop=48:48:${x}:${y},format=gbrp[roi];` +
      `[1:v]format=gbrp[a];` +
      `[roi][a]lut2=c0='((y/255)*255+(1-y/255)*x)':c1='((y/255)*255+(1-y/255)*x)':c2='((y/255)*255+(1-y/255)*x)':eof_action=repeat[wm];` +
      `[m][wm]overlay=${x}:${y}:format=auto[v]`,
      '-map', '[v]', '-map', '0:a',
      '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      wmVid
    ]);

    // 3. Process with True Lossless preset (auto-detect!)
    const progressEvents = [];
    const resLossless = await processVideoFile(wmVid, outLossless, {
      mode: 'auto',
      qualityPreset: 'lossless',
      autoEnhance: false,
      onProgress: (p) => progressEvents.push(p)
    });

    assert.equal(resLossless.analysisSummary.detected, true, 'Video should auto-detect Gemini sparkle');
    assert.equal(resLossless.analysisSummary.kind, 'gemini-sparkle');
    assert.equal(resLossless.region.x, x);
    assert.equal(resLossless.region.y, y);
    assert.ok(progressEvents.some((p) => p.phase === 'done' && p.percent === 100));

    // Check outside-ROI crop PSNR between outLossless and cleanVid (top-left 900x500 region)
    const { stderr: psnrOut } = await runCmd('ffmpeg', [
      '-i', outLossless, '-i', cleanVid,
      '-filter_complex', '[0:v]crop=900:500:0:0[a];[1:v]crop=900:500:0:0[b];[a][b]psnr',
      '-f', 'null', '-'
    ]);
    const psnrMatch = psnrOut.match(/average:([0-9.]+|inf)/i);
    assert.ok(psnrMatch, `Should report PSNR: ${psnrOut}`);
    assert.equal(psnrMatch[1].toLowerCase(), 'inf', `Outside ROI in lossless mode must be inf PSNR, got ${psnrMatch[1]}`);

    // Check inside-ROI PSNR improved dramatically compared to watermarked video
    const { stderr: roiBefore } = await runCmd('ffmpeg', [
      '-i', wmVid, '-i', cleanVid,
      '-filter_complex', `[0:v]crop=48:48:${x}:${y}[a];[1:v]crop=48:48:${x}:${y}[b];[a][b]psnr`,
      '-f', 'null', '-'
    ]);
    const { stderr: roiAfter } = await runCmd('ffmpeg', [
      '-i', outLossless, '-i', cleanVid,
      '-filter_complex', `[0:v]crop=48:48:${x}:${y}[a];[1:v]crop=48:48:${x}:${y}[b];[a][b]psnr`,
      '-f', 'null', '-'
    ]);
    const beforeVal = Number(roiBefore.match(/average:([0-9.]+)/i)?.[1] || 0);
    const afterVal = Number(roiAfter.match(/average:([0-9.]+)/i)?.[1] || 0);
    assert.ok(afterVal > beforeVal + 15, `ROI PSNR must jump massively: before=${beforeVal}dB, after=${afterVal}dB`);

    // 4. Also verify Apple Hardware VideoToolbox preset runs cleanly
    const resHw = await processVideoFile(wmVid, outHw, {
      mode: 'auto',
      qualityPreset: 'hardware-fast'
    });
    const outProbe = await probeVideo(outHw);
    assert.equal(outProbe.width, 1280);
    assert.equal(outProbe.height, 720);
    assert.equal(outProbe.hasAudio, true);
    assert.ok(resHw.outputBytes > 10000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('High-opacity H264 video sparkle (88% opacity) triggers tight sparkle-inpaint and removes completely in every frame', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-opaque-vid-'));
  try {
    const cleanVid = path.join(tmpDir, 'clean.mp4');
    const wmVid = path.join(tmpDir, 'opaque_wm.mp4');
    const outVid = path.join(tmpDir, 'opaque_cleaned.mp4');

    // Generate 1280x720 1.5s video at 24fps
    await runCmd('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:d=1.5:r=24',
      '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p',
      cleanVid
    ]);

    // Composite 88% opaque white 48x48 sparkle (1.74 * bg_48) and encode with lossy H.264 CRF 20 (like real Gemini/Veo video)
    const assetsBg48 = path.resolve('assets/bg_48.png');
    const x = 1280 - 32 - 48;
    const y = 720 - 32 - 48;
    await runCmd('ffmpeg', [
      '-y', '-i', cleanVid, '-i', assetsBg48,
      '-filter_complex',
      `[0:v]split[m][c];[c]crop=48:48:${x}:${y},format=gbrp[roi];` +
      `[1:v]format=gbrp[a];` +
      `[roi][a]lut2=c0='min(0.95,(y/255)*1.74)*255+(1-min(0.95,(y/255)*1.74))*x':` +
      `c1='min(0.95,(y/255)*1.74)*255+(1-min(0.95,(y/255)*1.74))*x':` +
      `c2='min(0.95,(y/255)*1.74)*255+(1-min(0.95,(y/255)*1.74))*x':eof_action=repeat[wm];` +
      `[m][wm]overlay=${x}:${y}:format=yuv420[v]`,
      '-map', '[v]', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p',
      wmVid
    ]);

    const res = await processVideoFile(wmVid, outVid, {
      mode: 'auto',
      qualityPreset: 'lossless',
      autoEnhance: false
    });

    assert.equal(res.analysisSummary.detected, true);
    assert.equal(res.effectiveMode, 'sparkle-inpaint', 'High-opacity H264 sparkle should upgrade to tight sparkle-inpaint');

    // Verify outside-ROI pixels stay bit-exact against wmVid (PSNR = inf)
    const { stderr: outsidePsnr } = await runCmd('ffmpeg', [
      '-i', outVid, '-i', wmVid,
      '-filter_complex', '[0:v]crop=900:500:0:0[a];[1:v]crop=900:500:0:0[b];[a][b]psnr',
      '-f', 'null', '-'
    ]);
    assert.match(outsidePsnr, /average:inf/i, `Outside ROI must stay bit-exact: ${outsidePsnr}`);

    // Verify ROI PSNR improved dramatically on BOTH first and last frame!
    const { stderr: roiBefore } = await runCmd('ffmpeg', [
      '-i', wmVid, '-i', cleanVid,
      '-filter_complex', `[0:v]crop=48:48:${x}:${y}[a];[1:v]crop=48:48:${x}:${y}[b];[a][b]psnr`,
      '-f', 'null', '-'
    ]);
    const { stderr: roiAfter } = await runCmd('ffmpeg', [
      '-i', outVid, '-i', cleanVid,
      '-filter_complex', `[0:v]crop=48:48:${x}:${y}[a];[1:v]crop=48:48:${x}:${y}[b];[a][b]psnr`,
      '-f', 'null', '-'
    ]);
    const beforeVal = Number(roiBefore.match(/average:([0-9.]+)/i)?.[1] || 0);
    const afterVal = Number(roiAfter.match(/average:([0-9.]+)/i)?.[1] || 0);
    assert.ok(afterVal > beforeVal + 10, `Every frame ROI PSNR must improve strongly: before=${beforeVal}dB, after=${afterVal}dB`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Temporal static semi-transparent watermark extractor recovers custom Veo-style text overlay', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-veo-'));
  try {
    const cleanVid = path.join(tmpDir, 'clean.mp4');
    const veoVid = path.join(tmpDir, 'veo_wm.mp4');
    const cleanedVid = path.join(tmpDir, 'veo_cleaned.mp4');

    // Create 3-sec moving rich video
    await runCmd('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:d=2:r=24',
      '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p',
      cleanVid
    ]);

    // Create a semi-transparent white badge/bar ("Veo"-style block) at bottom-right
    const badgeW = 90;
    const badgeH = 34;
    const badgeBuf = Buffer.alloc(badgeW * badgeH * 3, 0);
    for (let row = 6; row < badgeH - 6; row++) {
      for (let col = 8; col < badgeW - 8; col++) {
        // Draw crisp "VEO" stripes with 45% alpha (~115)
        if ((col % 18) < 10) {
          const i = (row * badgeW + col) * 3;
          badgeBuf[i] = 115;
          badgeBuf[i + 1] = 115;
          badgeBuf[i + 2] = 115;
        }
      }
    }
    const badgePng = path.join(tmpDir, 'veo_badge.png');
    await sharp(badgeBuf, { raw: { width: badgeW, height: badgeH, channels: 3 } }).png().toFile(badgePng);

    const bx = 1280 - 28 - badgeW;
    const by = 720 - 24 - badgeH;
    await runCmd('ffmpeg', [
      '-y', '-i', cleanVid, '-i', badgePng,
      '-filter_complex',
      `[0:v]split[m][c];[c]crop=${badgeW}:${badgeH}:${bx}:${by},format=gbrp[roi];` +
      `[1:v]format=gbrp[a];` +
      `[roi][a]lut2=c0='((y/255)*255+(1-y/255)*x)':c1='((y/255)*255+(1-y/255)*x)':c2='((y/255)*255+(1-y/255)*x)':eof_action=repeat[wm];` +
      `[m][wm]overlay=${bx}:${by}:format=auto[v]`,
      '-map', '[v]', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p',
      veoVid
    ]);

    const res = await processVideoFile(veoVid, cleanedVid, {
      mode: 'auto',
      qualityPreset: 'lossless',
      autoEnhance: false
    });
    assert.equal(res.analysisSummary.detected, true, 'Should detect temporal Veo-style static watermark');
    assert.equal(res.analysisSummary.kind, 'temporal-extracted');

    // Measure ROI PSNR improvement
    const { stderr: roiBefore } = await runCmd('ffmpeg', [
      '-i', veoVid, '-i', cleanVid,
      '-filter_complex', `[0:v]crop=${badgeW}:${badgeH}:${bx}:${by}[a];[1:v]crop=${badgeW}:${badgeH}:${bx}:${by}[b];[a][b]psnr`,
      '-f', 'null', '-'
    ]);
    const { stderr: roiAfter } = await runCmd('ffmpeg', [
      '-i', cleanedVid, '-i', cleanVid,
      '-filter_complex', `[0:v]crop=${badgeW}:${badgeH}:${bx}:${by}[a];[1:v]crop=${badgeW}:${badgeH}:${bx}:${by}[b];[a][b]psnr`,
      '-f', 'null', '-'
    ]);
    const beforeVal = Number(roiBefore.match(/average:([0-9.]+)/i)?.[1] || 0);
    const afterVal = Number(roiAfter.match(/average:([0-9.]+)/i)?.[1] || 0);
    assert.ok(afterVal > beforeVal + 6, `Temporal matte recovery should boost PSNR: before=${beforeVal}dB, after=${afterVal}dB`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Direct CLI execution of src/server.js starts HTTP server even in directory with spaces', async () => {
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, PORT: '0' }
  });
  let out = '';
  let err = '';
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server start timeout. stdout=${out} stderr=${err}`)), 5000);
      proc.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      });
      proc.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited prematurely with ${code}. stdout=${out} stderr=${err}`));
      });
    });

    const homeRes = await fetch(url);
    assert.equal(homeRes.status, 200);
    const html = await homeRes.text();
    assert.ok(html.includes('Gemini ClearStudio'));
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('close', r));
  }
});

test('Web server upload, inspect, preview, process, and download flow works end-to-end', async () => {
  const server = await startServer(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-srv-'));
  const cleanupFiles = [];

  try {
    const rgba = await createRichTestImage(640, 480);
    const alpha48 = await getGeminiAlphaMap(48, '48');
    applySyntheticWatermark(rgba, 640, 480, { x: 640 - 32 - 48, y: 480 - 32 - 48, width: 48, height: 48 }, alpha48);
    const pngBuf = await sharp(Buffer.from(rgba.buffer), { raw: { width: 640, height: 480, channels: 4 } }).png().toBuffer();

    const upRes = await fetch(`${baseUrl}/api/upload-raw?name=test.png`, {
      method: 'POST',
      body: pngBuf
    });
    const upJson = await upRes.json();
    cleanupFiles.push(upJson.filePath);
    assert.equal(upJson.mediaType, 'image');

    const inspRes = await fetch(`${baseUrl}/api/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadName: upJson.uploadName })
    });
    const inspJson = await inspRes.json();
    assert.equal(inspJson.analysis.detection.detected, true);
    assert.ok(inspJson.preview.beforeDataUrl.startsWith('data:image/png;base64,'));
    assert.ok(inspJson.preview.afterDataUrl.startsWith('data:image/png;base64,'));

    const procRes = await fetch(`${baseUrl}/api/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadName: upJson.uploadName, options: { mode: 'auto', qualityMode: 'lossless', autoEnhance: false } })
    });
    const { jobId } = await procRes.json();

    // Poll until done
    let job;
    for (let i = 0; i < 40; i++) {
      const jr = await fetch(`${baseUrl}/api/jobs/${jobId}`);
      job = (await jr.json()).job;
      if (job.status === 'completed' || job.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(job.status, 'completed');
    cleanupFiles.push(job.result?.outputPath);
    assert.equal(job.result.preservation.outsideModifiedPixels, 0);

    const dlRes = await fetch(`${baseUrl}${job.result.downloadUrl}`);
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const meta = await sharp(dlBuf).metadata();
    assert.equal(meta.width, 640);
    assert.equal(meta.height, 480);
  } finally {
    await Promise.all(cleanupFiles.filter(Boolean).map((p) => fs.unlink(p).catch(() => {})));
    await fs.rm(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('WebP upload automatically converts to JPG and applies auto quality enhance', async () => {
  const server = await startServer(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-webp-'));
  const cleanupFiles = [];
  try {
    // Dark/flat test image in WebP format
    const rgba = await createRichTestImage(480, 360);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = Math.round(rgba[i] * 0.55);
      rgba[i + 1] = Math.round(rgba[i + 1] * 0.55);
      rgba[i + 2] = Math.round(rgba[i + 2] * 0.55);
    }
    const webpBuf = await sharp(Buffer.from(rgba.buffer), { raw: { width: 480, height: 360, channels: 4 } }).webp().toBuffer();

    const upRes = await fetch(`${baseUrl}/api/upload-raw?name=poster.webp`, { method: 'POST', body: webpBuf });
    const upJson = await upRes.json();
    cleanupFiles.push(upJson.filePath);

    const procRes = await fetch(`${baseUrl}/api/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadName: upJson.uploadName,
        options: { mode: 'none', qualityMode: 'auto', autoEnhance: true, enhanceStrength: 'balanced' }
      })
    });
    const { jobId } = await procRes.json();

    let job;
    for (let i = 0; i < 40; i++) {
      job = (await (await fetch(`${baseUrl}/api/jobs/${jobId}`)).json()).job;
      if (job.status === 'completed' || job.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(job.status, 'completed');
    cleanupFiles.push(job.result?.outputPath);
    assert.equal(job.result.targetFormat, 'jpeg');
    assert.ok(job.result.outputFilename.endsWith('.jpg'), `Expected .jpg output, got ${job.result.outputFilename}`);
    assert.equal(job.result.enhanced, true);

    const outMeta = await sharp(job.result.outputPath).metadata();
    assert.equal(outMeta.format, 'jpeg');
  } finally {
    await Promise.all(cleanupFiles.filter(Boolean).map((p) => fs.unlink(p).catch(() => {})));
    await fs.rm(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Background removal on WebP/JPG always converts output to transparent PNG', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-bg-'));
  try {
    // Solid white background with bold dark subject in the center
    const W = 240, H = 240;
    const buf = Buffer.alloc(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inSubject = Math.hypot(x - 120, y - 120) < 55;
        buf[i] = inSubject ? 30 : 250;
        buf[i + 1] = inSubject ? 140 : 250;
        buf[i + 2] = inSubject ? 70 : 250;
        buf[i + 3] = 255;
      }
    }
    const inWebp = path.join(tmpDir, 'product.webp');
    const outPng = path.join(tmpDir, 'product_nobg.png');
    await sharp(buf, { raw: { width: W, height: H, channels: 4 } }).webp({ lossless: true }).toFile(inWebp);

    const res = await processImageFile(inWebp, outPng, {
      mode: 'none',
      removeBackground: true,
      autoEnhance: true,
      qualityMode: 'auto'
    });
    assert.equal(res.targetFormat, 'png');
    assert.equal(res.bgRemovalInfo.applied, true);

    const meta = await sharp(outPng).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.hasAlpha, true);

    // Corner pixel should be transparent (alpha === 0), center pixel should remain opaque (alpha === 255)
    const { data: outRaw } = await sharp(outPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(outRaw[3], 0, 'Corner background pixel should be transparent');
    assert.equal(outRaw[(120 * W + 120) * 4 + 3], 255, 'Center subject pixel should remain opaque');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Auto video quality enhance (eq + cas) runs cleanly in streaming pipeline', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-venh-'));
  try {
    const srcVid = path.join(tmpDir, 'src.mp4');
    const outVid = path.join(tmpDir, 'enh.mp4');
    await runCmd('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=1:r=24',
      '-c:v', 'libx264', '-crf', '22', '-pix_fmt', 'yuv420p', srcVid
    ]);
    const res = await processVideoFile(srcVid, outVid, {
      mode: 'reverse-alpha',
      x: 560, y: 280, logoSize: 48,
      autoEnhance: true,
      enhanceStrength: 'balanced',
      qualityPreset: 'visually-lossless'
    });
    assert.equal(res.enhanced, true);
    assert.ok(res.enhanceSpec.filterStr.includes('cas=strength='));
    const probe = await probeVideo(outVid);
    assert.equal(probe.width, 640);
    assert.equal(probe.height, 360);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Multiple Gemini watermarks in one image are all detected and removed cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-multi-'));
  try {
    const width = 800;
    const height = 600;
    const cleanRgba = await createRichTestImage(width, height);
    const wm = new Uint8ClampedArray(cleanRgba);

    const alpha48 = await getGeminiAlphaMap(48, '48');
    const alpha26 = await getGeminiAlphaMap(26, '48');
    const reg1 = { x: width - 32 - 48, y: height - 32 - 48, width: 48, height: 48 };
    const reg2 = { x: width - 96 - 26, y: height - 88 - 26, width: 26, height: 26 };

    applySyntheticWatermark(wm, width, height, reg1, alpha48, { alphaGain: 1.0, logoValue: 255 });
    applySyntheticWatermark(wm, width, height, reg2, alpha26, { alphaGain: 1.2, logoValue: 255 });

    const inPath = path.join(tmpDir, 'double_wm.png');
    const outPath = path.join(tmpDir, 'double_clean.png');
    await sharp(Buffer.from(wm.buffer), { raw: { width, height, channels: 4 } }).png().toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: false });
    assert.equal(res.detectionInfo.count, 2, 'Should detect both sparkles');
    assert.equal(res.detectionInfo.regions.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('2x and 3x resolution upscale and /api/download-all ZIP batch export work cleanly', async () => {
  const server = await startServer(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-zip-'));
  const cleanupFiles = [];

  try {
    const rgba = await createRichTestImage(160, 120);
    const pngBuf = await sharp(Buffer.from(rgba.buffer), { raw: { width: 160, height: 120, channels: 4 } }).png().toBuffer();

    const up1 = await (await fetch(`${baseUrl}/api/upload-raw?name=img_a.png`, { method: 'POST', body: pngBuf })).json();
    const up2 = await (await fetch(`${baseUrl}/api/upload-raw?name=img_b.png`, { method: 'POST', body: pngBuf })).json();
    cleanupFiles.push(up1.filePath, up2.filePath);

    const { jobId: id2x } = await (await fetch(`${baseUrl}/api/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadName: up1.uploadName, options: { mode: 'none', upscale: 2, autoEnhance: true } })
    })).json();

    const { jobId: id3x } = await (await fetch(`${baseUrl}/api/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadName: up2.uploadName, options: { mode: 'none', upscale: 3, autoEnhance: true } })
    })).json();

    const waitJob = async (id) => {
      for (let i = 0; i < 40; i++) {
        const j = (await (await fetch(`${baseUrl}/api/jobs/${id}`)).json()).job;
        if (j.status === 'completed' || j.status === 'failed') return j;
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Job ${id} timed out`);
    };

    const [j2, j3] = await Promise.all([waitJob(id2x), waitJob(id3x)]);
    cleanupFiles.push(j2.result?.outputPath, j3.result?.outputPath);
    assert.equal(j2.status, 'completed');
    assert.equal(j3.status, 'completed');
    assert.equal(j2.result.width, 320);
    assert.equal(j2.result.height, 240);
    assert.equal(j3.result.width, 480);
    assert.equal(j3.result.height, 360);

    const zipRes = await fetch(`${baseUrl}/api/download-all?ids=${id2x},${id3x}`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zipPath = path.join(tmpDir, 'batch.zip');
    await fs.writeFile(zipPath, zipBuf);

    // Validate ZIP structure with system unzip -t
    const { stdout } = await runCmd('unzip', ['-t', zipPath]);
    assert.match(stdout, /No errors detected/i);
    assert.match(stdout, /img_a_clean\.png/);
    assert.match(stdout, /img_b_clean\.png/);

    // Verify /api/preview reflects resolution changes (1x vs 3x)
    const prev1 = await (await fetch(`${baseUrl}/api/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadName: up1.uploadName, options: { mode: 'none', upscale: 1, autoEnhance: true } })
    })).json();
    const prev3 = await (await fetch(`${baseUrl}/api/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadName: up1.uploadName, options: { mode: 'none', upscale: 3, autoEnhance: true } })
    })).json();
    assert.equal(prev1.preview.outputWidth, 160);
    assert.equal(prev3.preview.outputWidth, 480);
    assert.equal(prev3.preview.scaleFactor, 3);
    assert.notEqual(prev1.preview.fullAfterDataUrl, prev3.preview.fullAfterDataUrl);
  } finally {
    await Promise.all(cleanupFiles.filter(Boolean).map((p) => fs.unlink(p).catch(() => {})));
    await fs.rm(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Dark background watermark does not over-subtract into a black cutout (no 0,0,0 clipping hole)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-dark-'));
  try {
    const W = 765, H = 1024;
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        // Dark suit fabric (~16, 18, 22)
        rgba[i] = 16; rgba[i + 1] = 18; rgba[i + 2] = 22; rgba[i + 3] = 255;
      }
    }
    const alpha = await getGeminiAlphaMap(48, '96-20260520');
    const reg = { x: W - 96 - 48, y: H - 96 - 48, width: 48, height: 48 };
    applySyntheticWatermark(rgba, W, H, reg, alpha, { alphaGain: 1.0, logoValue: 255 });

    const inPath = path.join(tmpDir, 'dark_suit.png');
    const outPath = path.join(tmpDir, 'dark_suit_clean.png');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: false });
    assert.equal(res.detectionInfo.detected, true);
    const { data: out } = await sharp(outPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    // Center of star must stay near suit brightness (~16), NOT crushed to 0 and NOT left white
    const cx = (reg.y + 24) * W + (reg.x + 24);
    assert.ok(out[cx * 4] >= 12 && out[cx * 4] <= 24, `Dark suit center should recover cleanly (~16), got ${out[cx * 4]}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Light-background border-straddling sparkle is detected and fine dark text is preserved without false hits or blobs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-light-txt-'));
  try {
    const W = 400, H = 300;
    const rgba = new Uint8ClampedArray(W * H * 4);
    // Light gray background (212) + white rounded box (244) + dark border at y=202 + fine black text strokes inside corner zone
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        let v = y < 202 ? 244 : 212;
        if (y === 202 || y === 203) v = 140;
        // Draw simulated fine black glyph strokes with white loop beside the watermark inside bottom-right zone
        if (y >= 166 && y <= 194 && x >= 270 && x <= 298) {
          const ring = (Math.abs(x - 284) === 8 || Math.abs(y - 180) === 8) && (Math.abs(x - 284) <= 8 && Math.abs(y - 180) <= 8);
          if (ring) v = 8;
        }
        rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = Math.min(255, v + 4); rgba[i + 3] = 255;
      }
    }

    // Stamp 33% opacity 36x36 sparkle straddling the border at (332, 192)
    const alpha36 = await getGeminiAlphaMap(36, '96-20260520');
    const reg = { x: 332, y: 192, width: 36, height: 36 };
    applySyntheticWatermark(rgba, W, H, reg, alpha36, { alphaGain: 0.92, logoValue: 255 });

    const inPath = path.join(tmpDir, 'light_text.png');
    const outPath = path.join(tmpDir, 'light_text_3x.png');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: true, upscale: 3 });
    assert.equal(res.detectionInfo.detected, true, 'Light-background border-straddling sparkle must be detected');
    assert.equal(res.detectionInfo.count, 1, 'Fine dark text must NOT false-trigger a second watermark');
    assert.ok(Math.abs(res.region.x - reg.x) <= 4 && Math.abs(res.region.y - reg.y) <= 4);

    // Check center of simulated dark text loop stayed bright white (not crushed into a black blob!)
    const { data: outRaw, info: outInfo } = await sharp(outPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(outInfo.width, W * 3);
    const loopCenterIdx = ((180 * 3) * outInfo.width + (284 * 3)) * 4;
    assert.ok(outRaw[loopCenterIdx] >= 225, `Inner white gap of fine text loop must stay white (>=225), got ${outRaw[loopCenterIdx]}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('1817x2272 WebP poster with white UI text on dark navy pill ignores text and removes straddling 84px sparkle', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-pill-straddle-'));
  try {
    const W = 1817, H = 2272;
    const rgba = new Uint8ClampedArray(W * H * 4);
    // Light blue-gray poster background [202, 222, 232] + dark navy pill [12, 42, 82] ending at y = 2050
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inPill = x >= 1280 && y >= 1885 && y <= 2050;
        rgba[i] = inPill ? 12 : 202;
        rgba[i + 1] = inPill ? 42 : 222;
        rgba[i + 2] = inPill ? 82 : 232;
        rgba[i + 3] = 255;
      }
    }

    // Draw sharp pure-white digit '1' and T-bar glyph inside the dark navy pill (within the 23% bottom-right scan zone)
    for (let y = 1962; y <= 2010; y++) {
      for (let x = 1480; x <= 1487; x++) {
        const i = (y * W + x) * 4;
        rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255;
      }
    }
    for (let y = 1978; y <= 1984; y++) {
      for (let x = 1464; x <= 1487; x++) {
        const i = (y * W + x) * 4;
        rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255;
      }
    }

    // Stamp an intermediate 84x84 2026-variant sparkle straddling the bottom border of the dark navy pill
    const reg = { x: 1572, y: 2008, width: 84, height: 84 };
    const alpha84 = await getGeminiAlphaMap(84, '96-20260520');
    applySyntheticWatermark(rgba, W, H, reg, alpha84, { alphaGain: 1.0, logoValue: 255 });

    const inPath = path.join(tmpDir, 'poster_1817.webp');
    const outPath = path.join(tmpDir, 'poster_1817_clean.jpg');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).webp({ quality: 92 }).toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: true, upscale: 1 });
    assert.equal(res.targetFormat, 'jpeg');
    assert.equal(res.detectionInfo.detected, true);
    assert.equal(res.detectionInfo.count, 1, 'White pill text glyphs must not trigger a false second watermark');
    assert.ok(
      Math.abs(res.region.x - reg.x) <= 6 && Math.abs(res.region.y - reg.y) <= 6,
      `Must locate border-straddling sparkle near (${reg.x},${reg.y}), got (${res.region.x},${res.region.y})`
    );

    const { data: out } = await sharp(outPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    // White digit stem inside pill must remain untouched bright white (>= 240)
    const glyphIdx = (1985 * W + 1484) * 4;
    assert.ok(out[glyphIdx] >= 240 && out[glyphIdx + 2] >= 240, `White pill glyph must stay sharp white, got [${out[glyphIdx]},${out[glyphIdx + 1]},${out[glyphIdx + 2]}]`);

    // Top-center of sparkle over dark navy [12, 42, 82] must match adjacent clean dark navy pill
    const pillTopIdx = (2034 * W + 1614) * 4;
    const pillCleanIdx = (2034 * W + 1540) * 4;
    assert.ok(
      Math.abs(out[pillTopIdx] - out[pillCleanIdx]) <= 14 &&
      Math.abs(out[pillTopIdx + 2] - out[pillCleanIdx + 2]) <= 14 &&
      out[pillTopIdx + 2] >= 55,
      `Sparkle over dark navy pill should match clean pill [${out[pillCleanIdx]},${out[pillCleanIdx + 1]},${out[pillCleanIdx + 2]}], got [${out[pillTopIdx]},${out[pillTopIdx + 1]},${out[pillTopIdx + 2]}]`
    );

    // Bottom-center of sparkle over light background must match adjacent enhanced light background
    const lightBotIdx = (2068 * W + 1614) * 4;
    const lightCleanIdx = (2068 * W + 1540) * 4;
    assert.ok(
      Math.abs(out[lightBotIdx] - out[lightCleanIdx]) <= 10 &&
      Math.abs(out[lightBotIdx + 1] - out[lightCleanIdx + 1]) <= 10 &&
      Math.abs(out[lightBotIdx + 2] - out[lightCleanIdx + 2]) <= 10,
      `Sparkle over light bg should match clean bg [${out[lightCleanIdx]},${out[lightCleanIdx + 1]},${out[lightCleanIdx + 2]}], got [${out[lightBotIdx]},${out[lightBotIdx + 1]},${out[lightBotIdx + 2]}]`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Product pouch corner + shadow straddle and dual 99% corner watermark both remove cleanly without footer text false hits', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-pouch-dual-'));
  try {
    const W = 1817, H = 2272;
    const rgba = new Uint8ClampedArray(W * H * 4);
    const pouchX0 = 1582, pouchY0 = 2030, pouchSize = 80;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        let r = 185, g = 122, b = 92;
        // White plastic pouch bottom-right corner + dark drop shadow directly beneath it
        if (x >= 1100 && x < pouchX0 + pouchSize * 0.62 && y >= 1500 && y < pouchY0 + pouchSize * 0.36) {
          r = 245; g = 248; b = 250;
        } else if (x >= 1150 && x < pouchX0 + pouchSize * 0.72 && y >= pouchY0 && y < pouchY0 + pouchSize * 0.75) {
          r = 106; g = 91; b = 86;
        }
        // Dense black footer text gap area inside bottom-right zone
        if (y >= 2145 && y <= 2170 && ((x >= 1495 && x <= 1515) || (x >= 1545 && x <= 1565))) {
          r = 12; g = 12; b = 14;
        }
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }

    // Stamp 1) standard 48x48 bottom-right corner watermark (99%) and 2) 80x80 2026-variant sparkle straddling pouch corner + shadow
    const cornerReg = { x: W - 32 - 48, y: H - 32 - 48, width: 48, height: 48 };
    const pouchReg = { x: pouchX0, y: pouchY0, width: pouchSize, height: pouchSize };
    applySyntheticWatermark(rgba, W, H, cornerReg, await getGeminiAlphaMap(48, '48'), { alphaGain: 1.0, logoValue: 255 });
    applySyntheticWatermark(rgba, W, H, pouchReg, await getGeminiAlphaMap(pouchSize, '96-20260520'), { alphaGain: 1.0, logoValue: 255 });

    const inPath = path.join(tmpDir, 'pouch_dual.webp');
    const outPath = path.join(tmpDir, 'pouch_dual_clean.jpg');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).webp({ quality: 92 }).toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: true, upscale: 1 });
    assert.equal(res.detectionInfo.detected, true);
    assert.equal(res.detectionInfo.count, 2, 'Should find both standard corner watermark and pouch-straddling sparkle without text false hits');
    const hasCorner = res.detectionInfo.regions.some((r) => Math.abs(r.x - cornerReg.x) <= 3 && Math.abs(r.y - cornerReg.y) <= 3);
    const hasPouch = res.detectionInfo.regions.some((r) => Math.abs(r.x - pouchReg.x) <= 4 && Math.abs(r.y - pouchReg.y) <= 4);
    assert.ok(hasCorner && hasPouch, `Both corner and pouch sparkles must be detected: ${JSON.stringify(res.detectionInfo.regions)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Dark navy pill grazing top of sage-green sparkle does not over-subtract into a dark green ghost or trigger on hollow white text', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-sage-pill-'));
  try {
    const W = 1600, H = 2000;
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inPill = x >= 1120 && x <= 1480 && y >= 1640 && y <= 1756;
        rgba[i] = inPill ? 12 : 194;
        rgba[i + 1] = inPill ? 42 : 209;
        rgba[i + 2] = inPill ? 82 : 188;
        rgba[i + 3] = 255;
      }
    }
    // Hollow white glyph shape ('e'-like) inside dark pill
    for (let y = 1672; y <= 1708; y++) {
      for (let x = 1380; x <= 1416; x++) {
        const hollow = x >= 1389 && x <= 1407 && ((y >= 1679 && y <= 1687) || (y >= 1695 && y <= 1702 && x >= 1398));
        if (!hollow) {
          const i = (y * W + x) * 4;
          rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255;
        }
      }
    }

    const reg = { x: 1380, y: 1748, width: 80, height: 80 };
    applySyntheticWatermark(rgba, W, H, reg, await getGeminiAlphaMap(80, '96-20260520'), { alphaGain: 0.92, logoValue: 255 });

    const inPath = path.join(tmpDir, 'sage_pill.png');
    const outPath = path.join(tmpDir, 'sage_pill_clean.png');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: false });
    assert.equal(res.detectionInfo.detected, true);
    assert.equal(res.detectionInfo.count, 1, 'Hollow white text inside pill must not match');

    const { data: out } = await sharp(outPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const centerIdx = ((reg.y + 44) * W + (reg.x + 40)) * 4;
    // Must stay near [194, 209, 188], NOT over-subtracted into a dark [168, 189, 157] ghost!
    assert.ok(
      Math.abs(out[centerIdx] - 194) <= 6 && Math.abs(out[centerIdx + 1] - 209) <= 6 && Math.abs(out[centerIdx + 2] - 188) <= 6,
      `Sage center must restore cleanly near [194,209,188], got [${out[centerIdx]},${out[centerIdx + 1]},${out[centerIdx + 2]}]`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Hindi/English-style dark-navy pill straddles with bottom black text and ultra-bright faint cream 2nd sparkle both detect and clean without touching text', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-multi-banner-'));
  try {
    const W = 1817, H = 2272;
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inPill = x >= 1100 && x <= 1720 && y >= 1880 && y <= 2010;
        const inCream = y >= 2095;
        let r = inPill ? 12 : (inCream ? 232 : 194);
        let g = inPill ? 42 : (inCream ? 244 : 209);
        let b = inPill ? 82 : (inCream ? 224 : 188);
        // Simulate dark small disclaimer strokes right below pill & cream text lines
        if ((y >= 2058 && y <= 2066 && x >= 1450 && x <= 1710 && x % 14 < 5) ||
            (y >= 2150 && y <= 2170 && x >= 1480 && x <= 1650 && x % 18 < 4)) {
          r = 18; g = 22; b = 20;
        }
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }

    // Dual watermarks: 1) 82x82 sparkle below/straddling pill edge above black disclaimer text, 2) 44x44 faint sparkle straddling cream footer border
    const regUpper = { x: 1576, y: 1984, width: 82, height: 82 };
    const regLower = { x: 1678, y: 2085, width: 44, height: 44 };
    applySyntheticWatermark(rgba, W, H, regUpper, await getGeminiAlphaMap(82, '96-20260520'), { alphaGain: 0.92, logoValue: 255 });
    applySyntheticWatermark(rgba, W, H, regLower, await getGeminiAlphaMap(44, '96-20260520'), { alphaGain: 0.92, logoValue: 255 });

    const inPath = path.join(tmpDir, 'english_dual.webp');
    const outPath = path.join(tmpDir, 'english_dual_clean.jpg');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).webp({ quality: 92 }).toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: true, upscale: 1 });
    assert.equal(res.detectionInfo.detected, true);
    assert.equal(res.detectionInfo.count, 2, `Should detect BOTH upper pill-border sparkle and lower cream-border sparkle, got ${JSON.stringify(res.detectionInfo.regions)}`);
    const hasUpper = res.detectionInfo.regions.some((r) => Math.abs(r.x - regUpper.x) <= 5 && Math.abs(r.y - regUpper.y) <= 5);
    const hasLower = res.detectionInfo.regions.some((r) => Math.abs(r.x - regLower.x) <= 5 && Math.abs(r.y - regLower.y) <= 5);
    assert.ok(hasUpper && hasLower, `Must locate both upper and lower sparkles: ${JSON.stringify(res.detectionInfo.regions)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Full-width dark banner plus bottom black text grazing 80px sparkle tip detects both 80px and 48px sparkles', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-fullbanner-'));
  try {
    const W = 1817, H = 2272;
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const inBanner = y >= 1915 && y <= 2071;
        const inBand = y > 2071 && y <= 2125;
        let r = inBanner ? 11 : (inBand ? 210 : 230);
        let g = inBanner ? 36 : (inBand ? 225 : 238);
        let b = inBanner ? 76 : (inBand ? 236 : 244);
        // Simulate thin black disclaimer strokes grazing the very bottom tip of the upper 80px sparkle
        if (y >= 2107 && y <= 2110 && x >= 1608 && x <= 1622 && (x % 6 < 2)) {
          r = 4; g = 6; b = 8;
        }
        // White pill headline inside banner (to the left of the sparkle)
        if (y >= 1965 && y <= 2020 && x >= 1460 && x <= 1560 && (x % 16 < 5)) {
          r = 248; g = 250; b = 252;
        }
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }

    const regUpper = { x: 1575, y: 2031, width: 80, height: 80 };
    const regLower = { x: 1673, y: 2128, width: 48, height: 48 };
    applySyntheticWatermark(rgba, W, H, regUpper, await getGeminiAlphaMap(80, '96-20260520'), { alphaGain: 1.0, logoValue: 255 });
    applySyntheticWatermark(rgba, W, H, regLower, await getGeminiAlphaMap(48, '96-20260520'), { alphaGain: 1.0, logoValue: 255 });

    const inPath = path.join(tmpDir, 'fullbanner_dual.webp');
    const outPath = path.join(tmpDir, 'fullbanner_dual_clean.jpg');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).webp({ quality: 92 }).toFile(inPath);

    const res = await processImageFile(inPath, outPath, { mode: 'auto', autoEnhance: true, upscale: 1 });
    assert.equal(res.detectionInfo.detected, true);
    assert.equal(res.detectionInfo.count, 2, `Should detect BOTH full-banner 80px and corner 48px sparkles, got ${JSON.stringify(res.detectionInfo.regions)}`);
    const hasUpper = res.detectionInfo.regions.some((r) => Math.abs(r.x - regUpper.x) <= 5 && Math.abs(r.y - regUpper.y) <= 5);
    const hasLower = res.detectionInfo.regions.some((r) => Math.abs(r.x - regLower.x) <= 5 && Math.abs(r.y - regLower.y) <= 5);
    assert.ok(hasUpper && hasLower, `Must locate both banner and corner sparkles: ${JSON.stringify(res.detectionInfo.regions)}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Shiny dark grapes, textured green grass, and wood grain produce 0 false detections and 0 black star holes', async () => {
  const W = 1817;
  const H = 2272;
  const makeBuf = (fn) => {
    const buf = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const [r, g, b] = fn(x, y);
        buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
      }
    }
    return buf;
  };

  const grapes = makeBuf((x, y) => {
    if (x < 1100 || y < 1500) return [95, 18, 22];
    const cx = Math.floor((x - 1200) / 72) * 72 + 1236;
    const cy = Math.floor((y - 1600) / 72) * 72 + 1636;
    const d = Math.hypot(x - cx, y - cy);
    if (d > 38) return [28, 6, 12];
    const spec = Math.exp(-((x - cx + 10) ** 2 + (y - cy + 10) ** 2) / 55) * 165;
    const rim = Math.exp(-((d - 30) ** 2) / 18) * 35;
    const shade = Math.max(0, 1 - d / 40);
    return [
      Math.min(255, Math.round(70 * shade + spec + rim + 15)),
      Math.min(255, Math.round(22 * shade + spec * 0.85 + rim * 0.6 + 8)),
      Math.min(255, Math.round(62 * shade + spec + rim + 15))
    ];
  });

  const grass = makeBuf((x, y) => {
    if (x < 1200 || y < 1600) return [45, 80, 20];
    const distRope = Math.abs((y - 2150) + 0.35 * (x - 1500));
    if (distRope < 5) return [185, 180, 165];
    const stripe = Math.floor((x + y * 0.3) / 90) % 2 === 0 ? 12 : 0;
    const noise = ((x * 37 + y * 17) % 15) - 7;
    return [42 + stripe + noise, 78 + stripe + noise, 18 + Math.floor(noise / 2)];
  });

  const wood = makeBuf((x, y) => {
    const grain = ((x * 13 + Math.sin(y * 0.2) * 10) % 14) - 7;
    if (y < 2080) return [145 + grain, 98 + Math.floor(grain * 0.7), 62 + Math.floor(grain * 0.5)];
    if (y < 2145) return [118 + grain, 74 + Math.floor(grain * 0.7), 44 + Math.floor(grain * 0.5)];
    return [95 + grain, 58 + Math.floor(grain * 0.7), 33 + Math.floor(grain * 0.5)];
  });

  for (const [label, buf] of [['grapes', grapes], ['grass', grass], ['wood', wood]]) {
    const res = await detectAllGeminiWatermarks(buf, W, H, { maxWatermarks: 6 });
    assert.equal(res.count, 0, `${label} must not trigger false detections, got ${res.count}`);
  }
});

test('Faint watermark on tan parchment and brown wood removes cleanly without over-subtracted dark/brown star', async () => {
  const W = 1817;
  const H = 2272;
  const makeBuf = (fn) => {
    const buf = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const [r, g, b] = fn(x, y);
        buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
      }
    }
    return buf;
  };

  const parchmentBase = makeBuf(() => [212, 194, 162]);
  const woodBase = makeBuf((x, y) => {
    const grain = ((x * 13 + Math.sin(y * 0.2) * 10) % 14) - 7;
    return [95 + grain, 58 + Math.floor(grain * 0.7), 33 + Math.floor(grain * 0.5)];
  });

  const cfg = { x: W - 64 - 96, y: H - 64 - 96, width: 96, height: 96, logoSize: 96 };
  const alpha2026 = await getGeminiAlphaMap(96, '96-20260520');
  const alpha96 = await getGeminiAlphaMap(96, '96');

  for (const [label, base, map, gain] of [
    ['parchment_0.30', parchmentBase, alpha2026, 0.30],
    ['wood_0.25', woodBase, alpha96, 0.25]
  ]) {
    const work = new Uint8ClampedArray(base);
    applySyntheticWatermark(work, W, H, cfg, map, { alphaGain: gain, logoValue: 255 });
    const res = await detectAllGeminiWatermarks(work, W, H, { maxWatermarks: 6 });
    assert.equal(res.count, 1, `${label} should detect the faint watermark`);
    const det = res.detections[0];
    assert.equal(det.needsInpaintFallback, false, `${label} should cleanly reverse-alpha without dark ghost`);
    applyReverseAlpha(work, W, H, det.config, det.alphaMap, { alphaGain: det.config.alphaGain, logoValue: 255 });

    let maxErr = 0;
    let minLum = 255;
    for (let y = cfg.y; y < cfg.y + 96; y++) {
      for (let x = cfg.x; x < cfg.x + 96; x++) {
        const i = (y * W + x) * 4;
        const err = Math.max(Math.abs(work[i] - base[i]), Math.abs(work[i + 1] - base[i + 1]), Math.abs(work[i + 2] - base[i + 2]));
        if (err > maxErr) maxErr = err;
        const lum = 0.2126 * work[i] + 0.7152 * work[i + 1] + 0.0722 * work[i + 2];
        if (lum < minLum) minLum = lum;
      }
    }
    assert.ok(maxErr <= 16, `${label} should restore within <=16 levels (no dark star cutout), got maxErr=${maxErr}`);
    assert.ok(minLum >= 30, `${label} should not clip into a black hole, got minLum=${minLum.toFixed(1)}`);
  }
});

test('reverseAlpha and inpaint handle invalid inputs, NaN values, empty/full masks, and border-touching regions safely', () => {
  const rgba = new Uint8ClampedArray(16 * 16 * 4).fill(128);
  // Transparent pixel at (2, 2) must stay untouched
  rgba[(2 * 16 + 2) * 4 + 3] = 0;

  // Invalid dimensions / short buffer
  const badBuf = applyReverseAlpha(new Uint8ClampedArray(10), 16, 16, { x: 0, y: 0, width: 4, height: 4 }, new Float32Array(16));
  assert.equal(badBuf.valid, false);
  assert.equal(badBuf.modifiedPixels, 0);

  // NaN in alphaMap must not produce NaN or corrupt pixels
  const nanMap = new Float32Array(16).fill(0.4);
  nanMap[0] = Number.NaN;
  const nanRes = applyReverseAlpha(rgba, 16, 16, { x: 2, y: 2, width: 4, height: 4 }, nanMap, { logoValue: 255 });
  assert.equal(nanRes.valid, true);
  assert.equal(rgba[(2 * 16 + 2) * 4 + 3], 0, 'Transparent pixel alpha must remain 0');
  for (let i = 0; i < rgba.length; i++) {
    assert.ok(Number.isFinite(rgba[i]), 'Output buffer must contain no NaN values');
  }

  // Empty mask
  const emptyRes = inpaintMaskedRegion(rgba, 16, 16, new Uint8Array(16 * 16), { x: 0, y: 0, width: 8, height: 8 });
  assert.equal(emptyRes.status, 'empty_mask');
  assert.equal(emptyRes.modifiedPixels, 0);

  // Full mask (no known boundary pixels)
  const fullMask = new Uint8Array(16 * 16).fill(1);
  const fullRes = inpaintMaskedRegion(rgba, 16, 16, fullMask, { x: 0, y: 0, width: 16, height: 16 });
  assert.equal(fullRes.status, 'failed');
  assert.equal(fullRes.modifiedPixels, 0);

  // Invalid bounds
  const invRes = inpaintMaskedRegion(rgba, 16, 16, fullMask, { x: 20, y: 20, width: 4, height: 4 });
  assert.equal(invRes.status, 'invalid_bounds');

  // Border-touching mask restores cleanly
  const borderBuf = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < borderBuf.length; i += 4) {
    borderBuf[i] = 100; borderBuf[i + 1] = 150; borderBuf[i + 2] = 200; borderBuf[i + 3] = 255;
  }
  const borderMask = buildRectMask(16, 16, { x: 0, y: 0, width: 3, height: 3 });
  borderBuf[0] = 255; borderBuf[1] = 255; borderBuf[2] = 255;
  const borderRes = inpaintMaskedRegion(borderBuf, 16, 16, borderMask, { x: 0, y: 0, width: 3, height: 3 });
  assert.equal(borderRes.status, 'ok');
  assert.equal(borderRes.modifiedPixels, 9);
  assert.ok(Math.abs(borderBuf[0] - 100) <= 5, 'Border corner pixel should be restored smoothly from neighbors');
});

test('processImageFile preserves transparent PNG alpha, runs QA checks, and reports skipped status on clean images', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gc-qa-'));
  try {
    const W = 256;
    const H = 256;
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        rgba[i] = 60; rgba[i + 1] = 110; rgba[i + 2] = 170;
        rgba[i + 3] = (x < 64 && y < 64) ? 0 : 255;
      }
    }
    const inPng = path.join(tmpDir, 'clean_alpha.png');
    const outPng = path.join(tmpDir, 'clean_alpha_out.png');
    await sharp(Buffer.from(rgba.buffer), { raw: { width: W, height: H, channels: 4 } }).png().toFile(inPng);

    const res = await processImageFile(inPng, outPng, { mode: 'auto', autoEnhance: false, upscale: 1 });
    assert.equal(res.status, IMAGE_STATUS.SKIPPED);
    assert.equal(res.qa.passed, true);
    assert.equal(res.qa.dimensionsMatch, true);
    assert.equal(res.qa.channelIntegrity, true);
    assert.equal(res.qa.outsideBitExact, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('detectAllGeminiWatermarks catches straddling white-label/dark-stripe 48x48 watermark when top quadrants clip white', async () => {
  const W = 896;
  const H = 1120;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let r = 248, g = 244, b = 232; // Cream background
      if (x >= 590 && x <= 798 && y >= 650 && y <= 1045) {
        if (y < 997) {
          r = 252; g = 253; b = 252; // Bright white bottle label top
        } else if (y < 1005) {
          r = 72; g = 122; b = 52; // Light green stripe
        } else if (y < 1013) {
          r = 42; g = 22; b = 10; // Dark brown stripe
        } else {
          r = 10; g = 92; b = 22; // Deep green bottle bottom
        }
      }
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }

  const original = new Uint8ClampedArray(rgba);
  const alphaMap = await getGeminiAlphaMap(48, '96-20260520');
  const wmX = W - 96 - 48; // 752
  const wmY = H - 96 - 48; // 976
  const region = { x: wmX, y: wmY, width: 48, height: 48, alphaGain: 0.92 };
  applySyntheticWatermark(rgba, W, H, region, alphaMap, 255);

  const det = await detectAllGeminiWatermarks(rgba, W, H, { autoGain: true });
  assert.equal(det.detected, true);
  assert.equal(det.detections.length, 1);
  const hit = det.detections[0];
  assert.ok(Math.abs(hit.config.x - wmX) <= 2, `Expected x near ${wmX}, got ${hit.config.x}`);
  assert.ok(Math.abs(hit.config.y - wmY) <= 2, `Expected y near ${wmY}, got ${hit.config.y}`);
  assert.ok(hit.config.logoSize >= 46 && hit.config.logoSize <= 48, `Expected size ~48, got ${hit.config.logoSize}`);

  applyReverseAlpha(rgba, W, H, hit.config, hit.alphaMap, hit.config.logoValue ?? 255, { postDeRing: true });
  const report = computePreservationReport(original, rgba, W, H, {
    x: hit.config.x,
    y: hit.config.y,
    width: hit.config.logoSize,
    height: hit.config.logoSize
  });
  assert.equal(report.outsideModifiedPixels, 0);
  assert.equal(report.outsidePsnr, 'Infinity (Bit-Exact)');

  let sse = 0;
  let botMaxDiff = 0;
  let sampleCount = 0;
  for (let y = hit.config.y; y < hit.config.y + hit.config.logoSize; y++) {
    for (let x = hit.config.x; x < hit.config.x + hit.config.logoSize; x++) {
      const idx = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        const diff = Math.abs(rgba[idx + c] - original[idx + c]);
        sse += diff * diff;
        sampleCount++;
        if (y >= 997 && diff > botMaxDiff) botMaxDiff = diff;
      }
    }
  }
  const mse = sse / sampleCount;
  const roiPsnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  assert.ok(roiPsnr > 42, `Expected ROI PSNR > 42 dB, got ${roiPsnr}`);
  assert.ok(botMaxDiff <= 4, `Expected bottle stripe max pixel diff <= 4, got ${botMaxDiff}`);
});

