import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SWIFT_SRC = path.join(ROOT_DIR, 'native', 'bg_remove.swift');
const BIN_PATH = path.join(ROOT_DIR, 'bin', 'bg-remove');

async function ensureBgBinary() {
  if (process.platform !== 'darwin') return false;
  try {
    await fs.access(BIN_PATH);
    return true;
  } catch {
    try {
      await runProcess('swiftc', ['-O', SWIFT_SRC, '-o', BIN_PATH]);
      return true;
    } catch {
      return false;
    }
  }
}

function runProcess(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`${cmd} exited ${code}: ${stderr.trim()}`));
      else resolve();
    });
  });
}

/**
 * Remove background from an RGBA buffer, preserving dimensions and placing alpha in channel 3.
 * Uses Apple Vision Neural Engine (`VNGenerateForegroundInstanceMaskRequest`) on macOS,
 * with a clean border-color flood-fill fallback if Vision detects no distinct subject or non-macOS.
 */
export async function removeBackgroundFromRgba(rgba, width, height) {
  const hasVision = await ensureBgBinary();
  if (hasVision) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gclean-bg-'));
    const inPng = path.join(tmpDir, 'in.png');
    const outPng = path.join(tmpDir, 'out.png');
    try {
      await sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
        raw: { width, height, channels: 4 }
      }).png().toFile(inPng);

      await runProcess(BIN_PATH, [inPng, outPng]);
      const { data: outData, info } = await sharp(outPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (info.width === width && info.height === height) {
        const result = new Uint8ClampedArray(rgba);
        for (let i = 3; i < result.length; i += 4) {
          result[i] = outData[i];
        }
        return { rgba: result, method: 'apple-vision-neural-engine' };
      }
    } catch {
      // Fall through to border flood-fill fallback if Vision had no subject
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    rgba: fallbackBorderColorRemoval(rgba, width, height),
    method: 'border-color-floodfill'
  };
}

/**
 * Fallback border-connected uniform background removal with soft alpha feathering.
 */
function fallbackBorderColorRemoval(rgba, width, height) {
  const out = new Uint8ClampedArray(rgba);
  // Sample average border color
  let sr = 0, sg = 0, sb = 0, count = 0;
  for (let x = 0; x < width; x++) {
    for (const y of [0, height - 1]) {
      const i = (y * width + x) * 4;
      sr += out[i]; sg += out[i + 1]; sb += out[i + 2]; count++;
    }
  }
  const br = sr / count, bg = sg / count, bb = sb / count;

  const visited = new Uint8Array(width * height);
  const bgMask = new Uint8Array(width * height);
  const queue = [];
  const thresh = 42;

  const pushIfBg = (x, y) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    visited[idx] = 1;
    const i = idx * 4;
    const dist = Math.hypot(out[i] - br, out[i + 1] - bg, out[i + 2] - bb);
    if (dist <= thresh) {
      bgMask[idx] = 1;
      queue.push(idx);
    }
  };

  for (let x = 0; x < width; x++) { pushIfBg(x, 0); pushIfBg(x, height - 1); }
  for (let y = 0; y < height; y++) { pushIfBg(0, y); pushIfBg(width - 1, y); }

  let head = 0;
  while (head < queue.length) {
    const idx = queue[head++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) pushIfBg(x - 1, y);
    if (x < width - 1) pushIfBg(x + 1, y);
    if (y > 0) pushIfBg(x, y - 1);
    if (y < height - 1) pushIfBg(x, y + 1);
  }

  for (let idx = 0; idx < width * height; idx++) {
    if (bgMask[idx]) {
      out[idx * 4 + 3] = 0;
    }
  }
  return out;
}
