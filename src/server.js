import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import {
  analyzeImage,
  formatToExtension,
  generateImagePreviewPair,
  processImageFile,
  resolveTargetImageFormat
} from './processors/imageProcessor.js';
import {
  generateVideoPreviewPair,
  probeVideo,
  processVideoFile
} from './processors/videoProcessor.js';
import { analyzeVideoWatermark } from './core/videoAlphaExtractor.js';
import { jobManager } from './jobs/jobManager.js';
import { streamZipArchive } from './utils/zip.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);

// Cache analyzed video metadata + extracted alpha maps by filePath so preview tweaks are instant
const mediaCache = new Map();
const allowedMediaPaths = new Set();

async function ensureDirs() {
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });
  await fsp.mkdir(OUTPUTS_DIR, { recursive: true });
}

function sanitizeFilename(name) {
  return path.basename(name || 'media').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function detectMediaType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return null;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.tiff': 'image/tiff',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.webm': 'video/webm',
    '.svg': 'image/svg+xml'
  };
  return map[ext] || 'application/octet-stream';
}

function pickLocalFileMac() {
  return new Promise((resolve, reject) => {
    const script = 'POSIX path of (choose file with prompt "Select an image or video for Gemini ClearStudio")';
    execFile('osascript', ['-e', script], (err, stdout) => {
      if (err) {
        if (err.message?.includes('User canceled') || err.code === 1) return resolve(null);
        return reject(err);
      }
      resolve(stdout.trim() || null);
    });
  });
}

async function resolveInputFile(body) {
  if (body.filePath) {
    const resolved = path.resolve(body.filePath);
    const st = await fsp.stat(resolved);
    if (!st.isFile()) throw new Error('Specified path is not a file.');
    return { filePath: resolved, displayName: path.basename(resolved), sizeBytes: st.size };
  }
  if (body.uploadName) {
    const safe = path.basename(body.uploadName);
    const resolved = path.join(UPLOADS_DIR, safe);
    const st = await fsp.stat(resolved);
    if (!st.isFile()) throw new Error('Uploaded file not found.');
    return { filePath: resolved, displayName: safe.replace(/^[a-f0-9]+_/, ''), sizeBytes: st.size };
  }
  throw new Error('Missing filePath or uploadName.');
}

const MAX_CONCURRENT_JOBS = Math.max(2, Math.min(4, Math.floor((os.cpus()?.length || 4) / 2)));
let activeJobCount = 0;
const pendingJobs = [];

function runInJobPool(fn) {
  return new Promise((resolve) => {
    const start = async () => {
      activeJobCount++;
      try {
        await fn();
      } finally {
        activeJobCount--;
        const next = pendingJobs.shift();
        if (next) next();
        resolve();
      }
    };
    if (activeJobCount < MAX_CONCURRENT_JOBS) {
      start();
    } else {
      pendingJobs.push(start);
    }
  });
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  // 1. Streaming raw file upload (handles multi-GB files with zero RAM bloat)
  if (req.method === 'POST' && pathname === '/api/upload-raw') {
    await fsp.mkdir(UPLOADS_DIR, { recursive: true });
    const rawName = sanitizeFilename(url.searchParams.get('name') || 'upload.bin');
    const id = crypto.randomBytes(6).toString('hex');
    const storedName = `${id}_${rawName}`;
    const targetPath = path.join(UPLOADS_DIR, storedName);

    const ws = fs.createWriteStream(targetPath);
    let bytes = 0;
    await new Promise((resolve, reject) => {
      req.on('data', (chunk) => {
        bytes += chunk.length;
      });
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      req.on('error', reject);
    });

    return sendJson(res, 200, {
      uploadName: storedName,
      originalName: rawName,
      filePath: targetPath,
      sizeBytes: bytes,
      mediaType: detectMediaType(targetPath)
    });
  }

  // 2. Native macOS file picker (zero-copy for huge local videos)
  if (req.method === 'POST' && pathname === '/api/pick-file') {
    if (process.platform !== 'darwin') {
      return sendJson(res, 400, { error: 'Native picker is only available on macOS.' });
    }
    const picked = await pickLocalFileMac();
    if (!picked) return sendJson(res, 200, { cancelled: true });
    const st = await fsp.stat(picked);
    return sendJson(res, 200, {
      cancelled: false,
      filePath: picked,
      originalName: path.basename(picked),
      sizeBytes: st.size,
      mediaType: detectMediaType(picked)
    });
  }

  // 3. Inspect image or video + run watermark detection + generate initial preview
  if (req.method === 'POST' && pathname === '/api/inspect') {
    const body = await readJsonBody(req);
    const { filePath, displayName, sizeBytes } = await resolveInputFile(body);
    const mediaType = detectMediaType(filePath);
    if (!mediaType) {
      return sendJson(res, 400, { error: `Unsupported file type: ${path.extname(filePath)}` });
    }
    allowedMediaPaths.add(filePath);

    const skipPreview = Boolean(body.skipPreview);
    if (mediaType === 'image') {
      const analysis = await analyzeImage(filePath);
      const preview = skipPreview
        ? null
        : await generateImagePreviewPair(filePath, {
            mode: 'auto',
            autoEnhance: true,
            upscale: 3,
            force: false
          });
      return sendJson(res, 200, {
        mediaType: 'image',
        filePath,
        displayName,
        sizeBytes,
        analysis,
        preview
      });
    }

    // Video: probe + sample frames + auto-detect Gemini/Veo watermark
    const probe = await probeVideo(filePath);
    const watermarkAnalysis = await analyzeVideoWatermark(filePath, probe, { sampleCount: 20 });
    mediaCache.set(filePath, { probe, watermarkAnalysis });

    const sampleTs = Math.min(probe.duration * 0.25, Math.max(0, probe.duration - 0.5));
    const reg = watermarkAnalysis.region;
    const initialMode = watermarkAnalysis.recommendedMode || 'reverse-alpha';
    const preview = skipPreview
      ? null
      : await generateVideoPreviewPair(filePath, probe, sampleTs, {
          mode: 'auto',
          x: reg.x,
          y: reg.y,
          width: reg.width,
          height: reg.height,
          logoSize: reg.width,
          detections: watermarkAnalysis.detections,
          alphaMap: watermarkAnalysis.alphaMap,
          alphaGain: watermarkAnalysis.alphaGain || 1.0,
          logoValue: watermarkAnalysis.logoValue ?? 255
        });

    return sendJson(res, 200, {
      mediaType: 'video',
      filePath,
      displayName,
      sizeBytes,
      probe,
      analysis: {
        kind: watermarkAnalysis.kind,
        recommendedMode: initialMode,
        detected: watermarkAnalysis.detected,
        count: watermarkAnalysis.count || (watermarkAnalysis.detected ? 1 : 0),
        confidence: watermarkAnalysis.confidence,
        region: watermarkAnalysis.region,
        regions: (watermarkAnalysis.detections || [watermarkAnalysis.region]).map((d) => ({ x: d.x, y: d.y, width: d.width, height: d.height })),
        alphaGain: watermarkAnalysis.alphaGain || 1.0
      },
      preview
    });
  }

  // 4. Live calibration preview when user adjusts sliders / box / timestamp
  if (req.method === 'POST' && pathname === '/api/preview') {
    const body = await readJsonBody(req);
    const { filePath } = await resolveInputFile(body);
    const mediaType = detectMediaType(filePath);

    if (mediaType === 'image') {
      const preview = await generateImagePreviewPair(filePath, body.options || {});
      return sendJson(res, 200, { preview });
    }

    const cached = mediaCache.get(filePath);
    const probe = cached?.probe || await probeVideo(filePath);
    const opts = { ...(body.options || {}) };

    if (!opts.mode || opts.mode === 'auto') {
      opts.mode = 'auto';
      if (cached?.watermarkAnalysis?.detections) {
        opts.detections = cached.watermarkAnalysis.detections;
      } else {
        opts.mode = cached?.watermarkAnalysis?.recommendedMode || 'reverse-alpha';
      }
    }

    // Reuse temporal-extracted alphaMap if user selected auto/temporal
    if (!opts.alphaMap && cached?.watermarkAnalysis?.kind === 'temporal-extracted' && opts.useExtracted !== false) {
      opts.alphaMap = cached.watermarkAnalysis.alphaMap;
    }

    const preview = await generateVideoPreviewPair(
      filePath,
      probe,
      Number(body.timestampSec || 0),
      opts
    );
    return sendJson(res, 200, { preview });
  }

  // 5. Start processing job (returns immediately for video, streams progress via SSE)
  if (req.method === 'POST' && pathname === '/api/process') {
    await fsp.mkdir(OUTPUTS_DIR, { recursive: true });
    const body = await readJsonBody(req);
    const { filePath, displayName } = await resolveInputFile(body);
    const mediaType = detectMediaType(filePath);
    if (!mediaType) return sendJson(res, 400, { error: 'Unsupported media format.' });

    const options = body.options || {};
    const stem = path.basename(displayName, path.extname(displayName));
    const job = jobManager.createJob({ mediaType, displayName, filePath, options });

    if (mediaType === 'image') {
      const outExt = resolveImageOutExt(filePath, options);
      const outputPath = path.join(OUTPUTS_DIR, `${job.id}_${stem}_clean${outExt}`);

      runInJobPool(async () => {
        try {
          jobManager.updateProgress(job.id, { phase: 'processing', percent: 35, message: 'Enhancing quality & removing watermark...' });
          const result = await processImageFile(filePath, outputPath, options);
          jobManager.completeJob(job.id, {
            ...result,
            downloadUrl: `/api/download/${job.id}`,
            outputFilename: `${stem}_clean${outExt}`
          });
        } catch (err) {
          jobManager.failJob(job.id, err);
        }
      });

      return sendJson(res, 200, { jobId: job.id });
    }

    // Video streaming job
    const outExt = resolveVideoOutExt(filePath, options.qualityPreset || 'visually-lossless');
    const outputPath = path.join(OUTPUTS_DIR, `${job.id}_${stem}_clean${outExt}`);
    const cached = mediaCache.get(filePath);
    const videoOpts = { ...options };
    if (cached?.probe) videoOpts.probe = cached.probe;
    if (cached?.watermarkAnalysis && (!options.mode || options.mode === 'auto')) {
      videoOpts.preAnalyzed = cached.watermarkAnalysis;
    }

    runInJobPool(async () => {
      try {
        const result = await processVideoFile(filePath, outputPath, {
          ...videoOpts,
          signal: jobManager.getSignal(job.id),
          onProgress: (p) => jobManager.updateProgress(job.id, p)
        });
        jobManager.completeJob(job.id, {
          ...result,
          downloadUrl: `/api/download/${job.id}`,
          outputFilename: `${stem}_clean${outExt}`
        });
      } catch (err) {
        jobManager.failJob(job.id, err);
      }
    });

    return sendJson(res, 200, { jobId: job.id });
  }

  // 6. SSE job progress stream
  const sseMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9]+)\/events$/);
  if (req.method === 'GET' && sseMatch) {
    const jobId = sseMatch[1];
    const job = jobManager.getJob(jobId);
    if (!job) return sendJson(res, 404, { error: 'Job not found' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });

    const sendEvent = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent({ type: job.status === 'completed' ? 'done' : 'progress', job });
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      res.end();
      return;
    }

    const listener = (payload) => {
      sendEvent(payload);
      if (payload.type === 'done' || payload.type === 'error' || payload.type === 'cancelled') {
        cleanup();
        res.end();
      }
    };
    const cleanup = () => jobManager.off(`job:${jobId}`, listener);
    jobManager.on(`job:${jobId}`, listener);
    req.on('close', cleanup);
    return;
  }

  // 7. Job status / cancel / download / reveal
  const jobMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9]+)$/);
  if (req.method === 'GET' && jobMatch) {
    const job = jobManager.getJob(jobMatch[1]);
    return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: 'Job not found' });
  }

  const cancelMatch = pathname.match(/^\/api\/jobs\/([a-zA-Z0-9]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    const ok = jobManager.cancelJob(cancelMatch[1]);
    return sendJson(res, 200, { cancelled: ok });
  }

  const dlMatch = pathname.match(/^\/api\/download\/([a-zA-Z0-9]+)$/);
  if (req.method === 'GET' && dlMatch) {
    const job = jobManager.getJob(dlMatch[1]);
    if (!job || !job.result?.outputPath) {
      return sendJson(res, 404, { error: 'Output not ready' });
    }
    const outPath = job.result.outputPath;
    const st = await fsp.stat(outPath);
    res.writeHead(200, {
      'Content-Type': getContentType(outPath),
      'Content-Length': String(st.size),
      'Content-Disposition': `attachment; filename="${encodeURIComponent(job.result.outputFilename || path.basename(outPath))}"`
    });
    fs.createReadStream(outPath).pipe(res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/download-all') {
    const idsParam = url.searchParams.get('ids');
    const requestedIds = idsParam ? new Set(idsParam.split(',').filter(Boolean)) : null;
    const completed = jobManager.listJobs().filter((j) =>
      j.status === 'completed' &&
      j.result?.outputPath &&
      (!requestedIds || requestedIds.has(j.id))
    );
    if (completed.length === 0) {
      return sendJson(res, 404, { error: 'No completed exports available to download' });
    }
    if (completed.length === 1 && url.searchParams.get('zip') !== '1') {
      const only = completed[0];
      const outPath = only.result.outputPath;
      const st = await fsp.stat(outPath);
      res.writeHead(200, {
        'Content-Type': getContentType(outPath),
        'Content-Length': String(st.size),
        'Content-Disposition': `attachment; filename="${encodeURIComponent(only.result.outputFilename || path.basename(outPath))}"`
      });
      fs.createReadStream(outPath).pipe(res);
      return;
    }

    const entries = completed.map((j) => ({
      filePath: j.result.outputPath,
      name: j.result.outputFilename || path.basename(j.result.outputPath)
    }));
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="gemini_clearstudio_exports_${entries.length}.zip"`
    });
    await streamZipArchive(entries, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reveal') {
    const body = await readJsonBody(req);
    const job = jobManager.getJob(body.jobId);
    if (!job?.result?.outputPath) return sendJson(res, 404, { error: 'Output not found' });
    if (process.platform === 'darwin') {
      execFile('open', ['-R', job.result.outputPath]);
    }
    return sendJson(res, 200, { ok: true, path: job.result.outputPath });
  }

  if (req.method === 'GET' && pathname === '/api/media') {
    const reqFile = url.searchParams.get('filePath');
    if (!reqFile) return sendJson(res, 400, { error: 'Missing filePath' });
    const resolved = path.resolve(reqFile);
    if (!allowedMediaPaths.has(resolved)) {
      return sendJson(res, 403, { error: 'File not registered via inspect' });
    }
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.tif' || ext === '.tiff' || ext === '.avif') {
      const pngBuf = await sharp(resolved).png().toBuffer();
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(pngBuf.length) });
      res.end(pngBuf);
      return;
    }
    const st = await fsp.stat(resolved);
    res.writeHead(200, { 'Content-Type': getContentType(resolved), 'Content-Length': String(st.size) });
    fs.createReadStream(resolved).pipe(res);
    return;
  }

  return sendJson(res, 404, { error: 'API route not found' });
}

function resolveImageOutExt(inputPath, options = {}) {
  const inExt = path.extname(inputPath).toLowerCase();
  return formatToExtension(resolveTargetImageFormat(inExt, options));
}

function resolveVideoOutExt(inputPath, qualityPreset) {
  const inExt = path.extname(inputPath).toLowerCase();
  if (qualityPreset === 'lossless') {
    if (inExt === '.mkv') return '.mkv';
    if (inExt === '.mov') return '.mov';
    return '.mp4';
  }
  if (inExt === '.mov' || inExt === '.mkv' || inExt === '.mp4' || inExt === '.m4v') return inExt;
  return '.mp4';
}

async function handleStatic(req, res, url) {
  const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const fullPath = path.resolve(PUBLIC_DIR, `.${reqPath}`);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const st = await fsp.stat(fullPath);
    if (!st.isFile()) throw new Error('Not file');
    res.writeHead(200, {
      'Content-Type': getContentType(fullPath),
      'Content-Length': String(st.size)
    });
    fs.createReadStream(fullPath).pipe(res);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

export async function startServer(port = Number(process.env.PORT || 4321)) {
  await ensureDirs();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await handleStatic(req, res, url);
      }
    } catch (err) {
      console.error('Server error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal server error' });
      }
    }
  });

  let boundPort = port;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(boundPort, '127.0.0.1');
      });
      break;
    } catch (err) {
      if (err.code === 'EADDRINUSE' && boundPort !== 0 && !process.env.PORT) {
        console.warn(`Port ${boundPort} is busy, trying ${boundPort + 1}...`);
        boundPort += 1;
        continue;
      }
      throw err;
    }
  }
  const actualPort = server.address().port;
  console.log(`\n✨ Gemini ClearStudio running at http://127.0.0.1:${actualPort}`);
  console.log(`   Outputs saved to: ${OUTPUTS_DIR}\n`);
  return server;
}

const isDirectRun = Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isDirectRun) {
  startServer();
}
