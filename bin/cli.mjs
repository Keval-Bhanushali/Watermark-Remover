#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { formatToExtension, processImageFile, resolveTargetImageFormat } from '../src/processors/imageProcessor.js';
import { processVideoFile } from '../src/processors/videoProcessor.js';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);

function printHelp() {
  console.log(`
Gemini ClearStudio CLI — Lossless Gemini Watermark Remover (Images & Long Videos)

Usage:
  node bin/cli.mjs <input-file-or-dir> [options]

Options:
  -o, --output <path>       Output file or directory (default: <name>_clean.<ext>)
  --mode <mode>             auto | sparkle-inpaint | reverse-alpha | inpaint | none (default: auto)
  --quality <mode>          Images: auto | jpg | png | lossless (auto: WebP->JPG, BG Remove->PNG)
  --enhance <level>         Auto quality enhance: subtle | balanced | vivid | off (default: balanced)
  --no-enhance              Disable automatic quality enhancement
  --remove-bg               Remove image background and export transparent PNG
  --upscale [factor]        Upscale image 2x (default) or 3x with Lanczos3 + sharpening
  --preset <preset>         Videos: visually-lossless | hardware-fast | lossless | match-source
  --x <px> --y <px>         Manual watermark top-left coordinates
  --size <px>               Manual square watermark size (e.g. 48 or 96)
  --width <px> --height <px> Manual rectangular box dimensions (for inpaint)
  --gain <num>              Reverse alpha strength multiplier (default: auto)
  --time <ranges>           Video active time ranges in seconds, e.g. "0-15,40-60"
  --de-ring                 Apply gentle edge polish on JPEG/WebP compression artifacts
  --force                   Apply even if auto-detection confidence is low
  -h, --help                Show help
`);
}

function parseArgs(argv) {
  const opts = { inputs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-o' || a === '--output') opts.output = argv[++i];
    else if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--quality') opts.qualityMode = argv[++i];
    else if (a === '--preset') opts.qualityPreset = argv[++i];
    else if (a === '--enhance') opts.enhanceStrength = argv[++i];
    else if (a === '--no-enhance') opts.autoEnhance = false;
    else if (a === '--remove-bg') opts.removeBackground = true;
    else if (a === '--upscale') {
      const next = argv[i + 1];
      if (next === '1' || next === '2' || next === '3') { opts.upscale = Number(next); i++; }
      else opts.upscale = 2;
    }
    else if (a === '--x') opts.x = Number(argv[++i]);
    else if (a === '--y') opts.y = Number(argv[++i]);
    else if (a === '--size') opts.logoSize = Number(argv[++i]);
    else if (a === '--width') opts.width = Number(argv[++i]);
    else if (a === '--height') opts.height = Number(argv[++i]);
    else if (a === '--gain') opts.alphaGain = Number(argv[++i]);
    else if (a === '--time') opts.timeRanges = parseTimeRanges(argv[++i]);
    else if (a === '--de-ring') opts.deRing = true;
    else if (a === '--force') opts.force = true;
    else if (!a.startsWith('-')) opts.inputs.push(a);
    else throw new Error(`Unknown flag: ${a}`);
  }
  return opts;
}

function parseTimeRanges(str) {
  if (!str) return null;
  return str.split(',').map((seg) => {
    const [s, e] = seg.split('-').map(Number);
    return { startSec: s, endSec: e };
  }).filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec);
}

function defaultOutputPath(inputPath, mediaType, opts) {
  const dir = path.dirname(inputPath);
  const ext = path.extname(inputPath).toLowerCase();
  const stem = path.basename(inputPath, ext);
  if (mediaType === 'image') {
    const outExt = formatToExtension(resolveTargetImageFormat(ext, opts));
    return path.join(dir, `${stem}_clean${outExt}`);
  }
  return path.join(dir, `${stem}_clean${ext || '.mp4'}`);
}

async function runSingle(inputPath, outputPath, opts) {
  const ext = path.extname(inputPath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) {
    const res = await processImageFile(inputPath, outputPath, opts);
    console.log(
      `✓ Image: ${path.basename(inputPath)} -> ${path.basename(res.outputPath)} ` +
      `(${res.appliedMode}, outside-ROI untouched: ${res.preservation.untouchedRatio}%, PSNR: ${res.preservation.outsidePsnr})`
    );
    return;
  }

  if (VIDEO_EXTS.has(ext)) {
    let lastLen = 0;
    const res = await processVideoFile(inputPath, outputPath, {
      ...opts,
      onProgress: (p) => {
        const line = `\r[${String(p.percent).padStart(3)}%] ${p.phase}: ${p.message || ''}` +
          (p.etaSec != null ? ` (ETA ${p.etaSec}s)` : '');
        process.stdout.write(line.padEnd(lastLen, ' '));
        lastLen = line.length;
      }
    });
    process.stdout.write('\n');
    console.log(
      `✓ Video: ${path.basename(inputPath)} -> ${path.basename(res.outputPath)} ` +
      `(${res.effectiveMode}, ${res.probe.width}x${res.probe.height}, preset=${res.qualityPreset}, ` +
      `elapsed=${res.stats.elapsedSec}s, speed=${res.stats.avgSpeed || 'n/a'})`
    );
    return;
  }

  console.warn(`- Skipped unsupported file: ${inputPath}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.inputs.length === 0) {
    printHelp();
    process.exit(0);
  }

  for (const rawIn of opts.inputs) {
    const inPath = path.resolve(rawIn);
    const st = await fs.stat(inPath);
    if (st.isDirectory()) {
      const outDir = opts.output ? path.resolve(opts.output) : path.join(inPath, 'cleaned');
      const entries = await fs.readdir(inPath);
      for (const entry of entries) {
        const full = path.join(inPath, entry);
        const est = await fs.stat(full);
        if (!est.isFile()) continue;
        const ext = path.extname(entry).toLowerCase();
        if (!IMAGE_EXTS.has(ext) && !VIDEO_EXTS.has(ext)) continue;
        const mediaType = IMAGE_EXTS.has(ext) ? 'image' : 'video';
        const target = path.join(outDir, path.basename(defaultOutputPath(full, mediaType, opts)));
        await runSingle(full, target, opts);
      }
    } else {
      const ext = path.extname(inPath).toLowerCase();
      const mediaType = IMAGE_EXTS.has(ext) ? 'image' : VIDEO_EXTS.has(ext) ? 'video' : null;
      if (!mediaType) throw new Error(`Unsupported file extension: ${ext}`);
      const outPath = opts.output ? path.resolve(opts.output) : defaultOutputPath(inPath, mediaType, opts);
      await runSingle(inPath, outPath, opts);
    }
  }
}

main().catch((err) => {
  console.error('\nError:', err.message);
  process.exit(1);
});
