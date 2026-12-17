import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, '../../assets');

export const ALPHA_NOISE_FLOOR = 3 / 255;
export const ALPHA_THRESHOLD = 0.002;
export const MAX_ALPHA = 0.99;

const cachedMaps = new Map();

/**
 * Known Gemini model output dimensions mapped to their exact watermark configurations.
 * Covers standard 0.5K/1K/2K/4K Gemini 2.5 & 3.x layouts plus measured edge variants.
 */
const KNOWN_DIMENSIONS = new Map([
  ['2816x1536', [{ logoSize: 96, marginRight: 192, marginBottom: 192, variant: '96-20260520' }]],
  ['2752x1536', [
    { logoSize: 48, marginRight: 89, marginBottom: 89, variant: '48' },
    { logoSize: 96, marginRight: 64, marginBottom: 64, variant: '96' }
  ]],
  ['1408x768', [
    { logoSize: 46, marginRight: 32, marginBottom: 32, variant: '96' },
    { logoSize: 48, marginRight: 32, marginBottom: 32, variant: '48' }
  ]],
  ['2048x2048', [
    { logoSize: 96, marginRight: 64, marginBottom: 64, variant: '96' },
    { logoSize: 48, marginRight: 96, marginBottom: 96, variant: '48' }
  ]],
  ['2400x1792', [
    { logoSize: 96, marginRight: 64, marginBottom: 64, variant: '96' },
    { logoSize: 48, marginRight: 96, marginBottom: 96, variant: '48' }
  ]]
]);

/**
 * Load raw grayscale alpha map [0..1] from a reference background PNG.
 * Each pixel takes max(R, G, B) / 255.0.
 */
export async function loadAlphaMapFromPng(filePath) {
  const { data, info } = await sharp(filePath)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const alphaMap = new Float32Array(info.width * info.height);
  for (let i = 0; i < alphaMap.length; i++) {
    const j = i * 4;
    alphaMap[i] = Math.max(data[j], data[j + 1], data[j + 2]) / 255.0;
  }
  return { alphaMap, width: info.width, height: info.height };
}

/**
 * Bilinear interpolation of a square alpha map to an arbitrary target size.
 */
export function interpolateAlphaMap(srcMap, srcW, srcH, dstW, dstH = dstW) {
  if (srcW === dstW && srcH === dstH) return new Float32Array(srcMap);
  const out = new Float32Array(dstW * dstH);
  const scaleX = dstW > 1 ? (srcW - 1) / (dstW - 1) : 0;
  const scaleY = dstH > 1 ? (srcH - 1) / (dstH - 1) : 0;

  for (let y = 0; y < dstH; y++) {
    const fy = y * scaleY;
    const y0 = Math.floor(fy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const wy = fy - y0;

    for (let x = 0; x < dstW; x++) {
      const fx = x * scaleX;
      const x0 = Math.floor(fx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const wx = fx - x0;

      const v00 = srcMap[y0 * srcW + x0];
      const v10 = srcMap[y0 * srcW + x1];
      const v01 = srcMap[y1 * srcW + x0];
      const v11 = srcMap[y1 * srcW + x1];

      const top = v00 + (v10 - v00) * wx;
      const bot = v01 + (v11 - v01) * wx;
      out[y * dstW + x] = top + (bot - top) * wy;
    }
  }
  return out;
}

/**
 * Get a standard or scaled Gemini sparkle alpha map.
 */
export async function getGeminiAlphaMap(logoSize = 48, variant = null) {
  const effectiveVariant = variant || (logoSize === 48 ? '48' : '96');
  const cacheKey = `${effectiveVariant}:${logoSize}`;
  if (cachedMaps.has(cacheKey)) {
    return cachedMaps.get(cacheKey);
  }

  let baseFile = 'bg_96.png';
  if (effectiveVariant === '48') baseFile = 'bg_48.png';
  if (effectiveVariant === '96-20260520') baseFile = 'bg_96_20260520.png';

  const baseKey = `base:${baseFile}`;
  let base = cachedMaps.get(baseKey);
  if (!base) {
    base = await loadAlphaMapFromPng(path.join(ASSETS_DIR, baseFile));
    cachedMaps.set(baseKey, base);
  }

  const map = (base.width === logoSize && base.height === logoSize)
    ? base.alphaMap
    : interpolateAlphaMap(base.alphaMap, base.width, base.height, logoSize, logoSize);

  cachedMaps.set(cacheKey, map);
  return map;
}

const cachedTplDesc = new Map();

function buildSparseTpl(arr, size, mean, minVal = 0.002) {
  const rows = [];
  const cols = [];
  const vals = [];
  for (let r = 0; r < size; r++) {
    const base = r * size;
    for (let c = 0; c < size; c++) {
      const v = arr[base + c];
      if (v > minVal) {
        rows.push(r);
        cols.push(c);
        vals.push(v);
      }
    }
  }
  return {
    len: rows.length,
    spR: new Int32Array(rows),
    spC: new Int32Array(cols),
    spV: new Float32Array(vals),
    mean
  };
}

function buildTplDescriptor(alphaMap, size) {
  const stats = statsOfMap(alphaMap);
  const gradAlpha = sobelMag(alphaMap, size, size);
  const gradStats = statsOfMap(gradAlpha);
  const tplEdges = precomputeTemplateEdges(alphaMap, size);
  const tplSparse = buildSparseTpl(alphaMap, size, stats.mean, 0.002);
  const gradSparse = buildSparseTpl(gradAlpha, size, gradStats.mean, 0.002);
  return { alphaMap, stats, gradAlpha, gradStats, tplEdges, tplSparse, gradSparse };
}

async function getTemplateDescriptor(size, variant) {
  const effectiveVariant = variant || (size === 48 ? '48' : '96');
  const key = `${effectiveVariant}:${size}`;
  if (cachedTplDesc.has(key)) return cachedTplDesc.get(key);
  const alphaMap = await getGeminiAlphaMap(size, effectiveVariant);
  const desc = buildTplDescriptor(alphaMap, size);
  cachedTplDesc.set(key, desc);
  return desc;
}
export function getCandidateConfigs(width, height) {
  const candidates = [];
  const key = `${width}x${height}`;

  if (KNOWN_DIMENSIONS.has(key)) {
    for (const cfg of KNOWN_DIMENSIONS.get(key)) {
      candidates.push({ ...cfg });
    }
  }

  // Standard Gemini rule: >1024 on both axes => 96@64, else 48@32
  const primary = (width > 1024 && height > 1024)
    ? { logoSize: 96, marginRight: 64, marginBottom: 64, variant: '96' }
    : { logoSize: 48, marginRight: 32, marginBottom: 32, variant: '48' };
  const secondary = primary.logoSize === 96
    ? { logoSize: 48, marginRight: 32, marginBottom: 32, variant: '48' }
    : { logoSize: 96, marginRight: 64, marginBottom: 64, variant: '96' };

  const extras = [
    primary,
    secondary,
    { logoSize: 48, marginRight: 32, marginBottom: 32, variant: '96-20260520' },
    { logoSize: 48, marginRight: 96, marginBottom: 96, variant: '48' },
    { logoSize: 48, marginRight: 96, marginBottom: 96, variant: '96-20260520' },
    { logoSize: 96, marginRight: 192, marginBottom: 192, variant: '96-20260520' },
    { logoSize: 36, marginRight: 96, marginBottom: 96, variant: '96' },
    { logoSize: 36, marginRight: 96, marginBottom: 96, variant: '96-20260520' },
    { logoSize: 48, marginRight: 24, marginBottom: 24, variant: '48' }
  ];

  for (const cfg of extras) {
    const x = width - cfg.marginRight - cfg.logoSize;
    const y = height - cfg.marginBottom - cfg.logoSize;
    if (x < 0 || y < 0 || x + cfg.logoSize > width || y + cfg.logoSize > height) continue;
    const dup = candidates.some(
      (c) => c.logoSize === cfg.logoSize && c.marginRight === cfg.marginRight &&
             c.marginBottom === cfg.marginBottom && c.variant === cfg.variant
    );
    if (!dup) candidates.push(cfg);
  }
  return candidates;
}

/**
 * Compute normalized cross-correlation (NCC) between grayscale image ROI and alpha map,
 * plus Sobel edge gradient correlation so solid areas don't cause false positives.
 */
export function scoreTemplateMatch(rgba, imgW, imgH, rx, ry, size, alphaMap) {
  if (rx < 0 || ry < 0 || rx + size > imgW || ry + size > imgH) {
    return { spatialScore: -1, gradientScore: -1, combined: -1 };
  }

  const n = size * size;
  const roiGray = new Float32Array(n);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const idx = ((ry + row) * imgW + (rx + col)) * 4;
      roiGray[row * size + col] =
        (0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2]) / 255.0;
    }
  }

  const spatialScore = ncc(roiGray, alphaMap);
  const gradRoi = sobelMag(roiGray, size, size);
  const gradAlpha = sobelMag(alphaMap, size, size);
  const gradientScore = ncc(gradRoi, gradAlpha);

  // Also check dark-polarity match (inverted watermark if ever present)
  const combined = 0.55 * Math.max(0, spatialScore) + 0.45 * Math.max(0, gradientScore);
  return { spatialScore, gradientScore, combined };
}

function ncc(a, b) {
  const n = a.length;
  if (n === 0 || n !== b.length) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;

  let num = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    varA += da * da;
    varB += db * db;
  }
  const den = Math.sqrt(varA * varB);
  return den < 1e-8 ? 0 : num / den;
}

function sobelMag(src, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx =
        -src[(y - 1) * w + (x - 1)] + src[(y - 1) * w + (x + 1)] -
        2 * src[y * w + (x - 1)] + 2 * src[y * w + (x + 1)] -
        src[(y + 1) * w + (x - 1)] + src[(y + 1) * w + (x + 1)];
      const gy =
        -src[(y - 1) * w + (x - 1)] - 2 * src[(y - 1) * w + x] - src[(y - 1) * w + (x + 1)] +
        src[(y + 1) * w + (x - 1)] + 2 * src[(y + 1) * w + x] + src[(y + 1) * w + (x + 1)];
      out[y * w + x] = Math.hypot(gx, gy);
    }
  }
  return out;
}

function gradXY(src, w, h) {
  const gx = new Float32Array(w * h);
  const gy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      gx[i] = (
        -src[(y - 1) * w + x - 1] + src[(y - 1) * w + x + 1] -
        2 * src[y * w + x - 1] + 2 * src[y * w + x + 1] -
        src[(y + 1) * w + x - 1] + src[(y + 1) * w + x + 1]
      ) / 8;
      gy[i] = (
        -src[(y - 1) * w + x - 1] - 2 * src[(y - 1) * w + x] - src[(y - 1) * w + x + 1] +
        src[(y + 1) * w + x - 1] + 2 * src[(y + 1) * w + x] + src[(y + 1) * w + x + 1]
      ) / 8;
    }
  }
  return { gx, gy };
}

function precomputeTemplateEdges(alphaMap, size) {
  const { gx, gy } = gradXY(alphaMap, size, size);
  const pts = [];
  const quadNorm = [0, 0, 0, 0];
  const half = size / 2;
  let norm = 0;
  for (let r = 1; r < size - 1; r++) {
    for (let c = 1; c < size - 1; c++) {
      const i = r * size + c;
      const mag = Math.hypot(gx[i], gy[i]);
      if (mag >= 0.01) {
        const q = (r < half ? 0 : 2) + (c < half ? 0 : 1);
        pts.push({ r, c, gx: gx[i], gy: gy[i], mag, q });
        norm += mag;
        quadNorm[q] += mag;
      }
    }
  }
  const len = pts.length;
  const ptR = new Int32Array(len);
  const ptC = new Int32Array(len);
  const ptGx = new Float32Array(len);
  const ptGy = new Float32Array(len);
  const ptMag = new Float32Array(len);
  const ptQ = new Uint8Array(len);
  for (let k = 0; k < len; k++) {
    const p = pts[k];
    ptR[k] = p.r;
    ptC[k] = p.c;
    ptGx[k] = p.gx;
    ptGy[k] = p.gy;
    ptMag[k] = p.mag;
    ptQ[k] = p.q;
  }
  return {
    len,
    ptR,
    ptC,
    ptGx,
    ptGy,
    ptMag,
    ptQ,
    norm: norm || 1e-6,
    quadNorm: [quadNorm[0] || 1e-6, quadNorm[1] || 1e-6, quadNorm[2] || 1e-6, quadNorm[3] || 1e-6]
  };
}

/**
 * Soft-saturated oriented gradient dot product using pre-normalized image weights:
 * imgWx = gx / (|g| + 0.015), imgWy = gy / (|g| + 0.015).
 */
function orientedEdgeScore(imgWx, imgWy, imgW, rx, ry, tplEdges, innerStep = 1, quadOut = null) {
  let dot = 0;
  let subNorm = 0;
  let q0 = 0, q1 = 0, q2 = 0, q3 = 0;
  const { len, ptR, ptC, ptGx, ptGy, ptMag, ptQ } = tplEdges;
  for (let k = 0; k < len; k += innerStep) {
    const ii = (ry + ptR[k]) * imgW + (rx + ptC[k]);
    const contrib = imgWx[ii] * ptGx[k] + imgWy[ii] * ptGy[k];
    dot += contrib;
    if (innerStep > 1) subNorm += ptMag[k];
    if (quadOut) {
      const q = ptQ[k];
      if (q === 0) q0 += contrib;
      else if (q === 1) q1 += contrib;
      else if (q === 2) q2 += contrib;
      else q3 += contrib;
    }
  }
  if (quadOut) {
    const qn = tplEdges.quadNorm;
    quadOut[0] = q0 / qn[0];
    quadOut[1] = q1 / qn[1];
    quadOut[2] = q2 / qn[2];
    quadOut[3] = q3 / qn[3];
  }
  const denom = innerStep > 1 ? (subNorm || 1e-6) : tplEdges.norm;
  return dot / denom;
}

function buildSatPair(arr, w, h) {
  const stride = w + 1;
  const sat = new Float64Array((h + 1) * stride);
  const satSq = new Float64Array((h + 1) * stride);
  for (let r = 0; r < h; r++) {
    let rowSum = 0;
    let rowSq = 0;
    const srcBase = r * w;
    const dstBase = (r + 1) * stride;
    const prevBase = r * stride;
    for (let c = 0; c < w; c++) {
      const v = arr[srcBase + c];
      rowSum += v;
      rowSq += v * v;
      sat[dstBase + c + 1] = sat[prevBase + c + 1] + rowSum;
      satSq[dstBase + c + 1] = satSq[prevBase + c + 1] + rowSq;
    }
  }
  return { sat, satSq, stride };
}

function nccWindow(gray, satPair, rx, ry, size, sparseTpl, tplStd) {
  const { sat, satSq, stride } = satPair;
  const x0 = rx, y0 = ry, x1 = rx + size, y1 = ry + size;
  const i11 = y1 * stride + x1;
  const i01 = y1 * stride + x0;
  const i10 = y0 * stride + x1;
  const i00 = y0 * stride + x0;
  const sumA = sat[i11] - sat[i01] - sat[i10] + sat[i00];
  const sumSqA = satSq[i11] - satSq[i01] - satSq[i10] + satSq[i00];
  const n = size * size;
  const varA = sumSqA - (sumA * sumA) / n;
  if (varA < 1e-8) return 0;

  let dot = 0;
  const imgW = stride - 1;
  const { len, spR, spC, spV, mean: tplMean } = sparseTpl;
  for (let k = 0; k < len; k++) {
    dot += gray[(ry + spR[k]) * imgW + (rx + spC[k])] * spV[k];
  }
  const num = dot - tplMean * sumA;
  const den = Math.sqrt(varA) * tplStd;
  return den < 1e-8 ? 0 : num / den;
}

function statsOfMap(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const mean = sum / arr.length;
  let sq = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - mean;
    sq += d * d;
  }
  return { mean, std: Math.sqrt(sq) };
}

/**
 * Estimate optimal alphaGain and check whether reverse-alpha alone cleanly cancels the watermark
 * or leaves high-opacity / compression residuals that require tight-silhouette inpainting.
 */
export function solveOptimalAlphaGain(rgba, imgW, imgH, x, y, size, alphaMap, logoValue = 255) {
  return analyzeAlphaGainAndResidual(rgba, imgW, imgH, x, y, size, alphaMap, logoValue).alphaGain;
}

function hasFourQuadrantEdgeSupport(quadScores) {
  let strongCount = 0;
  let minQ = Infinity;
  for (let q = 0; q < 4; q++) {
    if (quadScores[q] >= 0.16) strongCount++;
    if (quadScores[q] < minQ) minQ = quadScores[q];
  }
  return strongCount >= 3 && minQ >= -0.05;
}

function patchOrientedEdge(lum, size, tplEdges) {
  const { gx, gy } = gradXY(lum, size, size);
  let dot = 0;
  const { len, ptR, ptC, ptGx, ptGy } = tplEdges;
  for (let k = 0; k < len; k++) {
    const ii = ptR[k] * size + ptC[k];
    const ix = gx[ii];
    const iy = gy[ii];
    const im = Math.hypot(ix, iy);
    if (im < 1e-5) continue;
    dot += (ix * ptGx[k] + iy * ptGy[k]) / (im + 0.015);
  }
  return dot / tplEdges.norm;
}

export function analyzeAlphaGainAndResidual(rgba, imgW, imgH, x, y, size, alphaMap, logoValue = 255) {
  const gains = [0.12, 0.18, 0.24, 0.30, 0.36, 0.42, 0.48, 0.55, 0.65, 0.75, 0.85, 0.92, 1.0, 1.08, 1.15, 1.25, 1.4, 1.55, 1.7, 1.85, 1.95];
  const n = size * size;
  const gradAlpha = sobelMag(alphaMap, size, size);
  const tplEdges = precomputeTemplateEdges(alphaMap, size);

  let maxRawAlpha = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(alphaMap[i]);
    if (a > maxRawAlpha) maxRawAlpha = a;
  }

  // Baseline spatial correlation & per-channel RGB values before removal
  const baseLum = new Float32Array(n);
  const baseR = new Float32Array(n);
  const baseG = new Float32Array(n);
  const baseB = new Float32Array(n);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const idx = ((y + row) * imgW + (x + col)) * 4;
      const aIdx = row * size + col;
      const r = rgba[idx] / 255.0;
      const g = rgba[idx + 1] / 255.0;
      const b = rgba[idx + 2] / 255.0;
      baseR[aIdx] = r;
      baseG[aIdx] = g;
      baseB[aIdx] = b;
      baseLum[aIdx] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }
  const beforeSpatial = ncc(baseLum, alphaMap);
  const beforeOriented = patchOrientedEdge(baseLum, size, tplEdges);

  let bestGain = 1.0;
  let bestPenalty = Infinity;
  let bestResidualSpatial = 0;
  let bestResidualGrad = 0;
  let bestRawResOe = 0;
  let bestSmoothDiff = 0;
  let bestClippedRatio = 0;

  for (const gain of gains) {
    const recon = new Float32Array(n);
    let activeCount = 0;
    let newlyClippedZero = 0;

    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        const aIdx = row * size + col;
        const rawA = Math.abs(alphaMap[aIdx]);
        const lum = baseLum[aIdx];
        const sig = Math.max(0, rawA - ALPHA_NOISE_FLOOR) * gain;
        if (sig < ALPHA_THRESHOLD) {
          recon[aIdx] = lum;
        } else {
          activeCount++;
          const a = Math.min(rawA * gain, MAX_ALPHA);
          const L = logoValue / 255.0;
          const rawVal = (lum - a * L) / (1 - a);
          const rawR = (baseR[aIdx] - a * L) / (1 - a);
          const rawG = (baseG[aIdx] - a * L) / (1 - a);
          const rawB = (baseB[aIdx] - a * L) / (1 - a);
          // Catch both luminance underflow and single-channel underflow (e.g. Red clipping to 0 on dark navy pills)
          if (rawVal < -0.02 || Math.min(rawR, rawG, rawB) < -0.02) {
            newlyClippedZero++;
          }
          recon[aIdx] = Math.max(0, Math.min(1, rawVal));
        }
      }
    }

    const clippedRatio = activeCount > 0 ? newlyClippedZero / activeCount : 0;
    // Signed oriented-edge residual PLUS smooth-row interior-to-outer brightness residual:
    // immune to dark/light card borders crossing the patch while preventing both blurred-edge under-subtraction
    // (bright star remaining) and dark-ghost over-subtraction.
    const rawResOe = patchOrientedEdge(recon, size, tplEdges);
    let smoothDiffSum = 0;
    let smoothRows = 0;
    const half = size / 2;
    for (let r = 0; r < size; r++) {
      let cSum = 0, cCnt = 0, lSum = 0, lCnt = 0, rSum = 0, rCnt = 0;
      for (let c = 0; c < size; c++) {
        const a = Math.abs(alphaMap[r * size + c]);
        const v = recon[r * size + c];
        if (a >= 0.22) { cSum += v; cCnt++; }
        else if (a <= 0.015) {
          if (c < half) { lSum += v; lCnt++; } else { rSum += v; rCnt++; }
        }
      }
      if (cCnt > 0 && lCnt > 0 && rCnt > 0) {
        const lm = lSum / lCnt;
        const rm = rSum / rCnt;
        if (Math.abs(lm - rm) <= 0.08) {
          smoothDiffSum += (cSum / cCnt) - 0.5 * (lm + rm);
          smoothRows++;
        }
      }
    }
    const smoothDiff = smoothRows >= Math.max(4, size * 0.15) ? (smoothDiffSum / smoothRows) : 0;
    const soft2026Under = maxRawAlpha <= 0.36 && clippedRatio === 0 && smoothDiff > 0.01 && gain <= 1.0;
    const negEdgeThresh = soft2026Under ? -0.14 : -0.03;
    const negGhostPenalty = (rawResOe < negEdgeThresh ? Math.abs(rawResOe) * 0.8 : 0) + (smoothDiff < -0.025 ? Math.abs(smoothDiff) * 1.4 : 0);
    const edgeW = soft2026Under ? 0.35 : 0.65;
    const diffW = soft2026Under ? 2.0 : 1.5;
    const penalty = edgeW * Math.abs(rawResOe) + diffW * Math.abs(smoothDiff) + negGhostPenalty + clippedRatio * 2.5 + Math.abs(gain - 1.0) * 0.008;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestGain = gain;
      const gradRecon = sobelMag(recon, size, size);
      bestResidualGrad = Math.abs(ncc(gradRecon, gradAlpha));
      bestResidualSpatial = Math.abs(ncc(recon, alphaMap));
      bestRawResOe = rawResOe;
      bestSmoothDiff = smoothDiff;
      bestClippedRatio = clippedRatio;
    }
  }

  const peakAlpha = Math.min(0.99, maxRawAlpha * bestGain);
  const suppression = beforeOriented - Math.abs(bestRawResOe);
  // Upgrade to tight sparkle-silhouette removal when opacity > 0.70, dark pixels clip below 0,
  // or reverse-alpha leaves a visible positive/negative concave star ghost.
  const needsInpaintFallback =
    peakAlpha > 0.70 ||
    bestClippedRatio > 0.14 ||
    bestRawResOe < -0.22 ||
    bestSmoothDiff < -0.045 ||
    Math.abs(bestRawResOe) > 0.28 ||
    (size !== 48 && size !== 96 && bestResidualGrad > 0.42 && Math.abs(bestRawResOe) > 0.14) ||
    (beforeOriented > 0.35 && suppression < 0.12);

  return {
    alphaGain: bestGain,
    peakAlpha: Number(peakAlpha.toFixed(4)),
    beforeSpatial: Number(beforeSpatial.toFixed(4)),
    beforeOriented: Number(beforeOriented.toFixed(4)),
    residualSpatial: Number(bestResidualSpatial.toFixed(4)),
    residualGradient: Number(bestResidualGrad.toFixed(4)),
    residualOriented: Number(bestRawResOe.toFixed(4)),
    smoothDiff: Number(bestSmoothDiff.toFixed(4)),
    penalty: Number(bestPenalty.toFixed(4)),
    clippedRatio: Number(bestClippedRatio.toFixed(4)),
    needsInpaintFallback
  };
}

/**
 * Detect Gemini sparkle watermark location, size, variant, and optimal gain.
 */
export async function detectGeminiWatermark(rgba, width, height, options = {}) {
  const candidates = getCandidateConfigs(width, height);
  let best = null;

  for (const cfg of candidates) {
    const alphaMap = await getGeminiAlphaMap(cfg.logoSize, cfg.variant);
    const x = width - cfg.marginRight - cfg.logoSize;
    const y = height - cfg.marginBottom - cfg.logoSize;
    const scores = scoreTemplateMatch(rgba, width, height, x, y, cfg.logoSize, alphaMap);
    // Prefer standard primary config slightly when scores are near-identical
    const bonus = cfg === candidates[0] ? 0.02 : 0;
    const rank = scores.combined + bonus;
    if (!best || rank > best.rank) {
      best = { cfg, x, y, alphaMap, scores, rank };
    }
  }

  // Optional local shift + scale refinement if confidence is borderline or searchShift requested
  const searchShift = options.searchShift !== false;
  if (searchShift && best && best.scores.combined < 0.55) {
    const baseCfg = candidates[0];
    const baseX = width - baseCfg.marginRight - baseCfg.logoSize;
    const baseY = height - baseCfg.marginBottom - baseCfg.logoSize;
    const sizeCandidates = Array.from(new Set([
      baseCfg.logoSize,
      Math.round(baseCfg.logoSize * 0.75),
      Math.round(baseCfg.logoSize * 0.85),
      Math.round(baseCfg.logoSize * 1.15),
      48,
      96
    ])).filter((s) => s >= 24 && s <= Math.min(width, height) / 2);

    for (const s of sizeCandidates) {
      const alphaMap = await getGeminiAlphaMap(s, s <= 52 ? '48' : '96');
      // Shift around expected corner within +-10px (step 2px, then +-1px)
      const cx = width - (s <= 52 ? 32 : 64) - s;
      const cy = height - (s <= 52 ? 32 : 64) - s;
      const anchors = [[cx, cy], [baseX, baseY]];
      for (const [ax, ay] of anchors) {
        for (let dy = -8; dy <= 8; dy += 2) {
          for (let dx = -8; dx <= 8; dx += 2) {
            const tx = ax + dx;
            const ty = ay + dy;
            const scores = scoreTemplateMatch(rgba, width, height, tx, ty, s, alphaMap);
            if (scores.combined > best.scores.combined + 0.04) {
              best = {
                cfg: {
                  logoSize: s,
                  marginRight: width - tx - s,
                  marginBottom: height - ty - s,
                  variant: s <= 52 ? '48' : '96'
                },
                x: tx,
                y: ty,
                alphaMap,
                scores,
                rank: scores.combined
              };
            }
          }
        }
      }
    }
  }

  if (!best) {
    return { detected: false, confidence: 0, config: null, alphaMap: null };
  }

  // Refine 1px neighborhood around best match
  let { x, y, cfg, alphaMap, scores } = best;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const s = scoreTemplateMatch(rgba, width, height, x + dx, y + dy, cfg.logoSize, alphaMap);
      if (s.combined > scores.combined + 0.015) {
        x += dx;
        y += dy;
        scores = s;
      }
    }
  }

  const confidence = Math.max(0, Math.min(1, scores.combined));
  const threshold = options.minConfidence ?? 0.22;
  const roiValid = hasWhiteSparklePolarityRgba(rgba, width, x, y, cfg.logoSize, alphaMap);
  const detected = confidence >= threshold && roiValid;

  const gainReport = options.autoGain !== false
    ? analyzeAlphaGainAndResidual(rgba, width, height, x, y, cfg.logoSize, alphaMap, 255)
    : { alphaGain: 1.0, peakAlpha: 0.5, residualSpatial: 0, residualGradient: 0, needsInpaintFallback: false };

  return {
    detected,
    confidence: Number(confidence.toFixed(4)),
    spatialScore: Number(scores.spatialScore.toFixed(4)),
    gradientScore: Number(scores.gradientScore.toFixed(4)),
    needsInpaintFallback: gainReport.needsInpaintFallback,
    peakAlpha: gainReport.peakAlpha,
    config: {
      x,
      y,
      width: cfg.logoSize,
      height: cfg.logoSize,
      logoSize: cfg.logoSize,
      marginRight: width - x - cfg.logoSize,
      marginBottom: height - y - cfg.logoSize,
      variant: cfg.variant,
      alphaGain: gainReport.alphaGain,
      logoValue: 255
    },
    alphaMap
  };
}

/**
 * Verify bright-star polarity & 4-arm symmetry so dark text/icons or asymmetric white UI text
 * (like '1', '/', or Gujarati glyphs on dark pill badges) can never trigger detection.
 */
function hasWhiteSparklePolarity(gray, imgW, rx, ry, size, alphaMap, enforceArms = true) {
  let centerSum = 0, centerCnt = 0;
  let outerSum = 0, outerCnt = 0;
  let botCenterSum = 0, botCenterCnt = 0;
  let botOuterSum = 0, botOuterCnt = 0;
  let centerMin = 1.0;
  let centerMax = 0.0;
  let darkCenterCnt = 0;
  let tightCoreMin = 1.0;
  let tightCoreCnt = 0;

  // Row-matched Top/Bottom & Column-matched Left/Right arm symmetry checks so horizontal/vertical
  // card borders cancel out per row/col. Also track split-half outer corners (sideA vs sideB)
  // so 1-corner object overlap (e.g. bright product corner next to a drop shadow) is still handled,
  // plus outer 20% tip checks to reject compact lowercase letters like 'e' inside dark pills.
  let tNum = 0, tHead = 0, tCnt = 0, tSideA = 0, tSideNA = 0, tSideB = 0, tSideNB = 0, tTipD = 0, tTipH = 0, tTipN = 0;
  let bNum = 0, bHead = 0, bCnt = 0, bSideA = 0, bSideNA = 0, bSideB = 0, bSideNB = 0, bTipD = 0, bTipH = 0, bTipN = 0;
  let lNum = 0, lHead = 0, lCnt = 0, lSideA = 0, lSideNA = 0, lSideB = 0, lSideNB = 0, lTipD = 0, lTipH = 0, lTipN = 0;
  let rNum = 0, rHead = 0, rCnt = 0, rSideA = 0, rSideNA = 0, rSideB = 0, rSideNB = 0, rTipD = 0, rTipH = 0, rTipN = 0;
  const half = size / 2;
  const armInset = size * 0.14;
  const tipStart = size * 0.28;

  for (let r = 0; r < size; r++) {
    const dr = r - half + 0.5;
    const isTop = dr < -armInset;
    const isBot = dr > armInset;
    const isOuterTipRow = Math.abs(dr) > tipStart;
    let rArm = 0, rArmN = 0, rArmCln = 0, rArmClnN = 0, rArmHi = 0, rArmHiN = 0, rOutAll = 0, rOutAllN = 0, rOutClean = 0, rOutCleanN = 0, rOutMax = 0;
    let rSideAAll = 0, rSideNAAll = 0, rSideACln = 0, rSideNACln = 0, rSideAMax = 0;
    let rSideBAll = 0, rSideNBAll = 0, rSideBCln = 0, rSideNBCln = 0, rSideBMax = 0;

    for (let c = 0; c < size; c++) {
      const a = alphaMap[r * size + c];
      const v = gray[(ry + r) * imgW + (rx + c)];
      const isBottomTip = r >= size * 0.62;
      if (a >= 0.25) {
        centerSum += v;
        centerCnt++;
        if (v < centerMin) centerMin = v;
        if (v > centerMax) centerMax = v;
        if (v < 0.12) darkCenterCnt++;
      }
      const dcCore = c - half + 0.5;
      if (a >= 0.25 && Math.hypot(dr, dcCore) <= size * 0.14) {
        tightCoreCnt++;
        if (v < tightCoreMin) tightCoreMin = v;
      }
      if (isBottomTip && a >= 0.15) {
        botCenterSum += v;
        botCenterCnt++;
      } else if (a <= 0.03) {
        outerSum += v;
        outerCnt++;
        if (isBottomTip) { botOuterSum += v; botOuterCnt++; }
      }

      if (isTop || isBot) {
        const dc = c - half + 0.5;
        if (a >= 0.14 && Math.abs(dc) <= Math.abs(dr)) {
          rArm += v;
          rArmN++;
          if (v >= 0.25) { rArmCln += v; rArmClnN++; }
          if (v >= 0.50) { rArmHi += v; rArmHiN++; }
        } else if (a <= 0.015) {
          rOutAll += v; rOutAllN++;
          if (v > rOutMax) rOutMax = v;
          if (v >= 0.25) { rOutClean += v; rOutCleanN++; }
          if (dc < 0) {
            rSideAAll += v; rSideNAAll++;
            if (v > rSideAMax) rSideAMax = v;
            if (v >= 0.25) { rSideACln += v; rSideNACln++; }
          } else {
            rSideBAll += v; rSideNBAll++;
            if (v > rSideBMax) rSideBMax = v;
            if (v >= 0.25) { rSideBCln += v; rSideNBCln++; }
          }
        }
      }
    }

    if ((isTop || isBot) && rArmN > 0 && rOutAllN > 0) {
      // On rows bright on both sides (max >= 0.50 left & right), exclude black text dots (< 0.25) so blank text gaps never fake contrast
      const bothSidesBright = rSideAMax >= 0.50 && rSideBMax >= 0.50;
      const om = (bothSidesBright && rOutCleanN > 0) ? (rOutClean / rOutCleanN) : (rOutAll / rOutAllN);
      const am = (bothSidesBright && om >= 0.60 && rArmHiN > 0)
        ? (rArmHi / rArmHiN)
        : ((bothSidesBright && rArmClnN > 0) ? (rArmCln / rArmClnN) : (rArm / rArmN));
      const d = am - om;
      const h = Math.max(0.08, 1.0 - om);
      const rowSA = (rSideAMax >= 0.50 && rSideNACln > 0) ? rSideACln : rSideAAll;
      const rowSNA = (rSideAMax >= 0.50 && rSideNACln > 0) ? rSideNACln : rSideNAAll;
      const rowSB = (rSideBMax >= 0.50 && rSideNBCln > 0) ? rSideBCln : rSideBAll;
      const rowSNB = (rSideBMax >= 0.50 && rSideNBCln > 0) ? rSideNBCln : rSideNBAll;
      if (isTop) {
        tNum += d; tHead += h; tCnt++;
        tSideA += rowSA; tSideNA += rowSNA; tSideB += rowSB; tSideNB += rowSNB;
        if (isOuterTipRow) { tTipD += d; tTipH += h; tTipN++; }
      } else {
        bNum += d; bHead += h; bCnt++;
        bSideA += rowSA; bSideNA += rowSNA; bSideB += rowSB; bSideNB += rowSNB;
        if (isOuterTipRow) { bTipD += d; bTipH += h; bTipN++; }
      }
    }
  }

  for (let c = 0; c < size; c++) {
    const dc = c - half + 0.5;
    const isLeft = dc < -armInset;
    const isRight = dc > armInset;
    if (!isLeft && !isRight) continue;
    const isOuterTipCol = Math.abs(dc) > tipStart;
    let cArm = 0, cArmN = 0, cArmCln = 0, cArmClnN = 0, cArmHi = 0, cArmHiN = 0, cOutAll = 0, cOutAllN = 0, cOutClean = 0, cOutCleanN = 0, cOutMax = 0;
    let cSideAAll = 0, cSideNAAll = 0, cSideACln = 0, cSideNACln = 0, cSideAMax = 0;
    let cSideBAll = 0, cSideNBAll = 0, cSideBCln = 0, cSideNBCln = 0, cSideBMax = 0;

    for (let r = 0; r < size; r++) {
      const dr = r - half + 0.5;
      const a = alphaMap[r * size + c];
      const v = gray[(ry + r) * imgW + (rx + c)];
      if (a >= 0.14 && Math.abs(dr) < Math.abs(dc)) {
        cArm += v;
        cArmN++;
        if (v >= 0.25) { cArmCln += v; cArmClnN++; }
        if (v >= 0.50) { cArmHi += v; cArmHiN++; }
      } else if (a <= 0.015) {
        cOutAll += v; cOutAllN++;
        if (v > cOutMax) cOutMax = v;
        if (v >= 0.25) { cOutClean += v; cOutCleanN++; }
        if (dr < 0) {
          cSideAAll += v; cSideNAAll++;
          if (v > cSideAMax) cSideAMax = v;
          if (v >= 0.25) { cSideACln += v; cSideNACln++; }
        } else {
          cSideBAll += v; cSideNBAll++;
          if (v > cSideBMax) cSideBMax = v;
          if (v >= 0.25) { cSideBCln += v; cSideNBCln++; }
        }
      }
    }

    if (cArmN > 0 && cOutAllN > 0) {
      const bothSidesBright = cSideAMax >= 0.50 && cSideBMax >= 0.50;
      const om = (bothSidesBright && cOutCleanN > 0) ? (cOutClean / cOutCleanN) : (cOutAll / cOutAllN);
      const am = (bothSidesBright && om >= 0.60 && cArmHiN > 0)
        ? (cArmHi / cArmHiN)
        : ((bothSidesBright && cArmClnN > 0) ? (cArmCln / cArmClnN) : (cArm / cArmN));
      const d = am - om;
      const h = Math.max(0.08, 1.0 - om);
      const colSA = (cSideAMax >= 0.50 && cSideNACln > 0) ? cSideACln : cSideAAll;
      const colSNA = (cSideAMax >= 0.50 && cSideNACln > 0) ? cSideNACln : cSideNAAll;
      const colSB = (cSideBMax >= 0.50 && cSideNBCln > 0) ? cSideBCln : cSideBAll;
      const colSNB = (cSideBMax >= 0.50 && cSideNBCln > 0) ? cSideNBCln : cSideNBAll;
      if (isLeft) {
        lNum += d; lHead += h; lCnt++;
        lSideA += colSA; lSideNA += colSNA; lSideB += colSB; lSideNB += colSNB;
        if (isOuterTipCol) { lTipD += d; lTipH += h; lTipN++; }
      } else {
        rNum += d; rHead += h; rCnt++;
        rSideA += colSA; rSideNA += colSNA; rSideB += colSB; rSideNB += colSNB;
        if (isOuterTipCol) { rTipD += d; rTipH += h; rTipN++; }
      }
    }
  }

  if (centerCnt === 0 || outerCnt === 0) return false;
  const centerMean = centerSum / centerCnt;
  const outerMean = outerSum / outerCnt;

  // Reject dark glyphs on white paper (white paper outer > 0.65, dark ink inside tight center or lower overall brightness)
  if (outerMean > 0.65 && ((tightCoreCnt > 0 && tightCoreMin < 0.24) || (centerMin < 0.18 && centerMean < outerMean + 0.06))) return false;

  // Reject hollow or sharp opaque white text/badge edges (e.g. 'e', 'o', 'd' on dark pill: pure white ring/stroke next to dark core/edge)
  // Using darkCenterCnt ratio (> 8%) prevents 1-5 black disclaimer pixels grazing a bottom sparkle tip from false-rejecting real watermarks.
  if (centerMax >= 0.88 && ((tightCoreCnt > 0 && tightCoreMin < 0.20) || (darkCenterCnt / centerCnt) > 0.08)) return false;

  // Star center (or lower half if upper half crosses a white card border) must be brighter than surrounding background
  const wholeBrighter = centerMean > outerMean + 0.015;
  const botBrighter = botCenterCnt > 0 && botOuterCnt > 0 && (botCenterSum / botCenterCnt) > (botOuterSum / botOuterCnt) + 0.02;
  if (!wholeBrighter && !botBrighter) return false;
  if (!enforceArms) return true;

  // All 4 arms must lift brighter than same-row/same-column outer pixels (allowing at most 1 arm where
  // a bright foreground object invades ONLY 1 diagonal corner while the arm still clears the darker corner).
  const arms = [
    [tNum, tHead, tCnt, tSideA, tSideNA, tSideB, tSideNB, tTipD, tTipH, tTipN],
    [bNum, bHead, bCnt, bSideA, bSideNA, bSideB, bSideNB, bTipD, bTipH, bTipN],
    [lNum, lHead, lCnt, lSideA, lSideNA, lSideB, lSideNB, lTipD, lTipH, lTipN],
    [rNum, rHead, rCnt, rSideA, rSideNA, rSideB, rSideNB, rTipD, rTipH, rTipN]
  ];
  let occludedExceptions = 0;
  let missingTips = 0;
  for (const [num, head, cnt, sA, nA, sB, nB, tipD, tipH, tipN] of arms) {
    if (cnt === 0) continue;
    const meanD = num / cnt;
    const meanHead = head / cnt;
    const normAlpha = num / head;
    const sideSpread = (nA && nB) ? Math.abs(sA / nA - sB / nB) : 0;
    const darkerSide = (nA && nB) ? Math.min(sA / nA, sB / nB) : (1.0 - meanHead);
    const armMeanEst = (1.0 - meanHead) + meanD; // note: meanHead tracks ~ (1 - omMean), so use darkerSide lift below
    const armAbsMean = ((nA && nB) ? 0.5 * (sA / nA + sB / nB) : (1.0 - meanHead)) + meanD;

    // Outer 20% tip check rejects lowercase hollow/compact text characters (e.g. 'e', 'o', 's') & rounded pill corners
    const tipSideSpread = (nA && nB) ? Math.abs(sA / nA - sB / nB) : 0;
    const tipDarkerSide = (nA && nB) ? Math.min(sA / nA, sB / nB) : (1.0 - meanHead);
    const tipAbsMean = tipN > 0 ? ((1.0 - (tipH / tipN)) + (tipD / tipN)) : 0;
    if (tipN > 0 && (tipH / tipN) >= 0.12) {
      const tipNorm = tipD / tipH;
      if (tipNorm < 0.015 && (tipD / tipN) < 0.01) {
        if (!(tipSideSpread >= 0.18 && (tipAbsMean - tipDarkerSide) >= 0.025)) {
          missingTips++;
        }
      }
    }

    if (meanHead >= 0.09) {
      if (normAlpha < 0.045 || meanD < 0.006) {
        if (sideSpread >= 0.18 && (armAbsMean - darkerSide) >= 0.03) {
          occludedExceptions++;
        } else {
          return false;
        }
      }
    } else if (meanD < -0.02) {
      return false;
    }
  }
  if (occludedExceptions > 1 || missingTips > 0) return false;

  return occludedExceptions === 1 ? 'occluded' : true;
}

function hasWhiteSparklePolarityRgba(rgba, imgW, rx, ry, size, alphaMap) {
  const patch = new Float32Array(size * size);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const i = ((ry + r) * imgW + (rx + c)) * 4;
      patch[r * size + c] = (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255.0;
    }
  }
  return hasWhiteSparklePolarity(patch, size, 0, 0, size, alphaMap);
}

const detectCache = new Map();

/**
 * Multi-watermark detector: finds ALL non-overlapping Gemini sparkles in the image/corner
 * across multiple scales (18..96px), plus standard Gemini catalog positions.
 */
export async function detectAllGeminiWatermarks(rgba, width, height, options = {}) {
  const maxWatermarks = options.maxWatermarks ?? 6;
  const minPrimaryConf = options.minConfidence ?? 0.30;
  const minSecondaryConf = options.minSecondaryConfidence ?? 0.40;

  // 1. Always start with the fast catalog/primary detector
  const primary = await detectGeminiWatermark(rgba, width, height, {
    ...options,
    minConfidence: minPrimaryConf
  });

  // 2. Scan bottom-right 25% corner zone across multiple sizes so multiple/stacked/re-edited sparkles are caught
  const zoneW = Math.min(width, Math.max(180, Math.round(width * 0.25)));
  const zoneH = Math.min(height, Math.max(180, Math.round(height * 0.25)));
  const zx0 = width - zoneW;
  const zy0 = height - zoneH;

  const zoneGray = new Float32Array(zoneW * zoneH);
  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let row = 0; row < zoneH; row++) {
    for (let col = 0; col < zoneW; col++) {
      const idx = ((zy0 + row) * width + (zx0 + col)) * 4;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      h1 = Math.imul(h1 ^ ((r << 16) | (g << 8) | b), 16777619) >>> 0;
      h2 = Math.imul(h2 + r + (g << 5) + (b << 11), 2246822519) >>> 0;
      zoneGray[row * zoneW + col] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0;
    }
  }
  const cacheKey = `${width}x${height}:${h1.toString(36)}:${h2.toString(36)}:${maxWatermarks}:${minPrimaryConf}:${minSecondaryConf}:${options.autoGain !== false}:${options.searchShift !== false}:${primary?.config?.x ?? -1}:${primary?.config?.y ?? -1}:${primary?.config?.logoSize ?? 0}`;
  if (detectCache.has(cacheKey)) {
    const hit = detectCache.get(cacheKey);
    detectCache.delete(cacheKey);
    detectCache.set(cacheKey, hit);
    return { ...hit, detections: hit.detections.map((d) => ({ ...d, config: { ...d.config } })) };
  }
  const zoneGrad = sobelMag(zoneGray, zoneW, zoneH);
  const zoneGradXY = gradXY(zoneGray, zoneW, zoneH);
  const zoneGraySat = buildSatPair(zoneGray, zoneW, zoneH);
  const zoneGradSat = buildSatPair(zoneGrad, zoneW, zoneH);
  const zoneN = zoneW * zoneH;
  const zoneWx = new Float32Array(zoneN);
  const zoneWy = new Float32Array(zoneN);
  for (let i = 0; i < zoneN; i++) {
    const ix = zoneGradXY.gx[i];
    const iy = zoneGradXY.gy[i];
    const im = Math.hypot(ix, iy);
    if (im >= 1e-5) {
      const inv = 1 / (im + 0.015);
      zoneWx[i] = ix * inv;
      zoneWy[i] = iy * inv;
    }
  }

  const minScanSize = Math.min(width, height) >= 1200 ? 36 : ((width < 200 && height < 200) ? 18 : 24);
  const scanSizes = [18, 22, 26, 30, 34, 36, 40, 44, 48, 56, 64, 72, 80, 88, 96].filter(
    (s) => s >= minScanSize && s <= zoneW && s <= zoneH
  );

  const rawCandidates = [];
  if (primary.detected && primary.config) {
    const pRx = primary.config.x - zx0;
    const pRy = primary.config.y - zy0;
    const primaryInZone = pRx >= 0 && pRy >= 0 && pRx + primary.config.logoSize <= zoneW && pRy + primary.config.logoSize <= zoneH;
    const primarySymmetric = primaryInZone
      ? hasWhiteSparklePolarity(zoneGray, zoneW, pRx, pRy, primary.config.logoSize, primary.alphaMap)
      : hasWhiteSparklePolarityRgba(rgba, width, primary.config.x, primary.config.y, primary.config.logoSize, primary.alphaMap);
    if (primarySymmetric) {
      rawCandidates.push({
        x: primary.config.x,
        y: primary.config.y,
        size: primary.config.logoSize,
        variant: primary.config.variant,
        alphaMap: primary.alphaMap,
        combined: primary.confidence,
        spatialScore: primary.spatialScore,
        gradientScore: primary.gradientScore,
        isPrimaryCatalog: true
      });
    }
  }

  const catalogConfigs = getCandidateConfigs(width, height);
  for (const size of scanSizes) {
    const variant = size <= 52 ? '48' : '96';
    const { alphaMap, stats: tplStats, gradStats, tplEdges, tplSparse, gradSparse } = await getTemplateDescriptor(size, variant);
    const step = size <= 30 ? 2 : size <= 50 ? 3 : 4;

    // Coarse spatial NCC + oriented-edge sweep (allows negative sp down to -0.45 when straddling dark/light cards)
    const peaks = [];
    for (const cfg of catalogConfigs) {
      if (cfg.logoSize !== size) continue;
      const rx = width - cfg.marginRight - size - zx0;
      const ry = height - cfg.marginBottom - size - zy0;
      if (rx >= 0 && ry >= 0 && rx <= zoneW - size && ry <= zoneH - size) {
        peaks.push({ rx, ry, score: 0.99 });
      }
    }
    for (let ry = 0; ry <= zoneH - size; ry += step) {
      for (let rx = 0; rx <= zoneW - size; rx += step) {
        const sp = nccWindow(zoneGray, zoneGraySat, rx, ry, size, tplSparse, tplStats.std);
        if (sp >= 0.35) {
          peaks.push({ rx, ry, score: sp });
        } else if (sp >= -0.45) {
          const oe = orientedEdgeScore(zoneWx, zoneWy, zoneW, rx, ry, tplEdges, 2);
          if (oe >= 0.24) {
            peaks.push({ rx, ry, score: oe });
          }
        }
      }
    }

    // Refine local maxima to 1px after pre-filtering basic white polarity so dark poster text never starves real sparkles.
    // Only accepted real sparkles enter acceptedLocal (size*0.5 NMS radius) so rejected text glyphs cannot shadow nearby sparkles.
    peaks.sort((a, b) => b.score - a.score);
    const acceptedLocal = [];
    const checkedCoarse = [];
    const quadBuf = [0, 0, 0, 0];
    for (const pk of peaks) {
      if (checkedCoarse.length >= 120 || acceptedLocal.length >= 12) break;
      if (acceptedLocal.some((v) => Math.hypot(v.rx - pk.rx, v.ry - pk.ry) < size * 0.5)) continue;
      if (checkedCoarse.some((v) => Math.hypot(v.rx - pk.rx, v.ry - pk.ry) < step * 1.6)) continue;
      if (!hasWhiteSparklePolarity(zoneGray, zoneW, pk.rx, pk.ry, size, alphaMap, false)) continue;
      checkedCoarse.push(pk);

      let bestRx = pk.rx;
      let bestRy = pk.ry;
      let bestComb = -1;
      let bestSp = 0;
      let bestGr = 0;
      let bestOe = 0;
      let bestQuadsOk = false;
      let bestTwoStrongQuads = false;
      let bestMinQuad = -1;
      let bestPol = false;
      let rawTopRx = pk.rx;
      let rawTopRy = pk.ry;
      let rawTopScore = -1;
      let rawTopSpRx = pk.rx;
      let rawTopSpRy = pk.ry;
      let rawTopSp = -1;
      const seenFine = new Set();

      const evalFine = (rx, ry) => {
        if (rx < 0 || ry < 0 || rx + size > zoneW || ry + size > zoneH) return;
        const key = (ry << 12) | rx;
        if (seenFine.has(key)) return;
        seenFine.add(key);
        const sp = nccWindow(zoneGray, zoneGraySat, rx, ry, size, tplSparse, tplStats.std);
        if (sp > rawTopSp) {
          rawTopSp = sp;
          rawTopSpRx = rx;
          rawTopSpRy = ry;
        }
        if (sp < -0.45) return;
        const oe = orientedEdgeScore(zoneWx, zoneWy, zoneW, rx, ry, tplEdges, 1, quadBuf);
        const minQ = Math.min(quadBuf[0], quadBuf[1], quadBuf[2], quadBuf[3]);
        const quadsSupport = hasFourQuadrantEdgeSupport(quadBuf);
        const spPos = Math.max(0, sp);
        const faintCreamBoost = (sp >= 0.42 && oe >= 0.23 && minQ >= 0.14) ? sp * 0.92 : 0;
        const pairedSupport = (quadsSupport && minQ >= 0.22 && sp >= 0.34 && oe >= 0.28) ? 0.565 * (sp + oe) : 0;
        const combUpper = Math.max(0.55 * spPos + 0.45, oe >= 0.36 ? oe * 0.96 : 0, faintCreamBoost, pairedSupport);
        if (combUpper > rawTopScore) {
          rawTopScore = combUpper;
          rawTopRx = rx;
          rawTopRy = ry;
        }
        if (combUpper <= bestComb) return;
        const gr = nccWindow(zoneGrad, zoneGradSat, rx, ry, size, gradSparse, gradStats.std);
        const baseComb = 0.55 * spPos + 0.45 * Math.max(0, gr);
        const actualFaintBoost = (faintCreamBoost > 0 && gr >= 0.08) ? faintCreamBoost : 0;
        const oeBoost = (oe >= 0.36 || (oe >= 0.32 && gr >= 0.12 && sp >= 0.05)) ? oe * 0.96 : 0;
        const comb = Math.max(baseComb, oeBoost, actualFaintBoost, pairedSupport);
        if (comb > bestComb) {
          let pol = hasWhiteSparklePolarity(zoneGray, zoneW, rx, ry, size, alphaMap, true);
          const twoStrongQuads = quadBuf.filter((q) => q >= 0.35).length >= 2 && minQ >= -0.15;
          if ((!pol || (pol === 'occluded' && !quadsSupport)) && twoStrongQuads && oe >= 0.33 && gr >= 0.12 && sp >= 0.05 && hasWhiteSparklePolarity(zoneGray, zoneW, rx, ry, size, alphaMap, false)) {
            pol = 'straddle';
          }
          if (pol) {
            bestComb = comb;
            bestSp = sp;
            bestGr = gr;
            bestOe = oe;
            bestQuadsOk = hasFourQuadrantEdgeSupport(quadBuf);
            bestTwoStrongQuads = twoStrongQuads;
            bestMinQuad = minQ;
            bestPol = pol;
            bestRx = rx;
            bestRy = ry;
          }
        }
      };

      evalFine(pk.rx, pk.ry);
      const fineStride = step >= 3 ? 2 : 1;
      for (let dy = -step; dy <= step; dy += fineStride) {
        for (let dx = -step; dx <= step; dx += fineStride) {
          evalFine(pk.rx + dx, pk.ry + dy);
        }
      }
      if (fineStride > 1) {
        const anchors = [[pk.rx, pk.ry]];
        const candBest = bestPol ? [bestRx, bestRy] : [rawTopRx, rawTopRy];
        if (candBest[0] !== pk.rx || candBest[1] !== pk.ry) anchors.push(candBest);
        if (rawTopSpRx !== anchors[0][0] || rawTopSpRy !== anchors[0][1]) {
          anchors.push([rawTopSpRx, rawTopSpRy]);
        }
        for (const [ax, ay] of anchors) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              evalFine(ax + dx, ay + dy);
            }
          }
        }
      }

      if (bestComb < 0 || !bestPol) continue;
      const minAccept = (!primary.detected || primary.confidence < 0.45) ? 0.32 : minSecondaryConf;
      const occludedNeedsStrongEdge = bestPol !== 'occluded' || (bestQuadsOk && bestMinQuad >= 0.24 && bestGr >= 0.16);
      const passesStandard = occludedNeedsStrongEdge && bestComb >= minAccept && bestSp >= 0.30 && bestGr >= 0.28 && bestOe >= 0.28;
      // Oriented edge detection with clean black-ink-filtered 4-arm & 4-quadrant checks handles card borders & dense surrounding text
      const passesOriented = occludedNeedsStrongEdge && bestQuadsOk && ((bestOe >= 0.38 && bestSp >= -0.45 && bestGr >= 0.05) || (bestOe >= 0.32 && bestGr >= 0.12 && bestSp >= 0.05)) && bestComb >= minAccept;
      const passesStraddlingHalf = !bestQuadsOk && bestPol !== 'occluded' && bestTwoStrongQuads && bestOe >= 0.33 && bestGr >= 0.12 && bestSp >= 0.05 && bestComb >= minAccept;
      const passesUltraBrightFaint = bestPol !== 'occluded' && bestComb >= minAccept && (
        (bestSp >= 0.42 && bestOe >= 0.23 && bestMinQuad >= 0.14 && bestGr >= 0.08) ||
        (bestQuadsOk && bestMinQuad >= 0.22 && bestSp >= 0.34 && bestOe >= 0.29)
      );
      if (passesStandard || passesOriented || passesStraddlingHalf || passesUltraBrightFaint) {
        acceptedLocal.push({ rx: bestRx, ry: bestRy });
        rawCandidates.push({
          x: zx0 + bestRx,
          y: zy0 + bestRy,
          size,
          variant,
          alphaMap,
          combined: Number(bestComb.toFixed(4)),
          spatialScore: Number(bestSp.toFixed(4)),
          gradientScore: Number(bestGr.toFixed(4)),
          isPrimaryCatalog: false,
          halfStraddleOnly: passesStraddlingHalf && !passesStandard && !passesOriented && !passesUltraBrightFaint
        });
      }
    }
  }

  // Non-maximum suppression: keep non-overlapping high-scoring sparkles
  rawCandidates.sort((a, b) => b.combined - a.combined);
  const kept = [];
  for (const cand of rawCandidates) {
    if (kept.length >= maxWatermarks) break;
    const minReq = kept.length === 0 ? minPrimaryConf : minSecondaryConf;
    if (cand.combined < minReq) continue;

    const cxA = cand.x + cand.size / 2;
    const cyA = cand.y + cand.size / 2;
    const overlaps = kept.some((k) => {
      const cxB = k.x + k.size / 2;
      const cyB = k.y + k.size / 2;
      const dist = Math.hypot(cxA - cxB, cyA - cyB);
      const minDist = 0.65 * Math.max(cand.size, k.size);
      return dist < minDist;
    });
    if (!overlaps) {
      kept.push(cand);
    }
  }

  // Fine-size tuning (+-4px in 2px steps) on kept non-standard-scale detections, then compare '48'/'96' vs '96-20260520'
  const detections = [];
  for (const k of kept) {
    let curX = k.x;
    let curY = k.y;
    let curSize = k.size;
    let bestMap = k.alphaMap;
    let bestVariant = k.variant;
    let bestConf = k.combined;
    let bestSp = k.spatialScore;
    let bestGr = k.gradientScore;

    if (!k.isPrimaryCatalog && k.size >= 28 && (k.combined < 0.94 || (k.size !== 48 && k.size !== 96))) {
      const fineSizes = [k.size - 4, k.size - 2, k.size, k.size + 2, k.size + 4].filter(
        (s) => s >= 24 && s <= zoneW && s <= zoneH
      );
      const baseCx = k.x + k.size / 2;
      const baseCy = k.y + k.size / 2;
      const fineQuadBuf = [0, 0, 0, 0];
      for (const s of fineSizes) {
        const sVar = s <= 52 ? '48' : '96';
        const { alphaMap: sMap, stats: sStats, gradStats: sGradStats, tplEdges: sEdges, tplSparse: sSparse, gradSparse: sGradSparse } = await getTemplateDescriptor(s, sVar);
        const baseRx = Math.round(baseCx - s / 2) - zx0;
        const baseRy = Math.round(baseCy - s / 2) - zy0;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const rx = baseRx + dx;
            const ry = baseRy + dy;
            if (rx < 0 || ry < 0 || rx + s > zoneW || ry + s > zoneH) continue;
            const sp = nccWindow(zoneGray, zoneGraySat, rx, ry, s, sSparse, sStats.std);
            if (sp < -0.45) continue;
            const gr = nccWindow(zoneGrad, zoneGradSat, rx, ry, s, sGradSparse, sGradStats.std);
            const oe = orientedEdgeScore(zoneWx, zoneWy, zoneW, rx, ry, sEdges, 1, fineQuadBuf);
            const cScore = Math.max(0.55 * Math.max(0, sp) + 0.45 * Math.max(0, gr), oe >= 0.36 ? oe * 0.96 : 0);
            if (cScore > bestConf + 0.002 && gr >= 0.05 && hasFourQuadrantEdgeSupport(fineQuadBuf) && hasWhiteSparklePolarity(zoneGray, zoneW, rx, ry, s, sMap, true)) {
              bestConf = Number(cScore.toFixed(4));
              bestSp = Number(sp.toFixed(4));
              bestGr = Number(gr.toFixed(4));
              curX = zx0 + rx;
              curY = zy0 + ry;
              curSize = s;
              bestMap = sMap;
              bestVariant = sVar;
            }
          }
        }
      }
    }

    let gainReport = options.autoGain !== false
      ? analyzeAlphaGainAndResidual(rgba, width, height, curX, curY, curSize, bestMap, 255)
      : { alphaGain: 1.0, peakAlpha: 0.5, residualSpatial: 0, residualGradient: 0, clippedRatio: 0, needsInpaintFallback: false };

    if (options.autoGain !== false) {
      const curErr = (gainReport.penalty ?? (gainReport.residualSpatial + gainReport.residualGradient + gainReport.clippedRatio * 2))
        + 0.30 * (gainReport.residualGradient ?? 0)
        + 0.35 * (gainReport.residualSpatial ?? 0);
      const alreadyCleanStd = (k.size === 48 || k.size === 96) && gainReport.alphaGain === 1.0 && (gainReport.penalty ?? 1) <= 0.02;
      if (!alreadyCleanStd) {
        const isNonStd = !k.isPrimaryCatalog && curSize !== 48 && curSize !== 96;
        const smallImg48 = !k.isPrimaryCatalog && (curSize === 48 || curSize === 46) && Math.min(width, height) < 1200;
        const wideStraddle = smallImg48 || k.halfStraddleOnly;
        const trySizes = wideStraddle
          ? [44, 46, 48].filter((s) => s >= 24 && s <= zoneW && s <= zoneH)
          : (isNonStd ? [curSize - 2, curSize, curSize + 2].filter((s) => s >= 24 && s <= zoneW && s <= zoneH) : [curSize]);
        const tryShifts = wideStraddle ? [-3, -2, -1, 0, 1, 2, 3] : (isNonStd ? [-1, 0, 1] : [0]);
        const origCx = curX + curSize / 2;
        const origCy = curY + curSize / 2;
        let bestAlt = null;
        for (const s of trySizes) {
          const altMap = await getGeminiAlphaMap(s, '96-20260520');
          for (const dy of tryShifts) {
            for (const dx of tryShifts) {
              const ax = Math.round(origCx - s / 2 + dx);
              const ay = Math.round(origCy - s / 2 + dy);
              if (ax < 0 || ay < 0 || ax + s > width || ay + s > height) continue;
              const altReport = analyzeAlphaGainAndResidual(rgba, width, height, ax, ay, s, altMap, 255);
              if ((altReport.beforeOriented ?? 0) < (gainReport.beforeOriented ?? 0) * 0.75) continue;
              const altErr = (altReport.penalty ?? (altReport.residualSpatial + altReport.residualGradient + altReport.clippedRatio * 2))
                + 0.30 * (altReport.residualGradient ?? 0)
                + 0.35 * (altReport.residualSpatial ?? 0);
              if (!altReport.needsInpaintFallback && (!bestAlt || altErr < bestAlt.err)) {
                bestAlt = { x: ax, y: ay, size: s, map: altMap, report: altReport, err: altErr };
              }
            }
          }
        }
        if (bestAlt && bestAlt.err + 0.002 < curErr) {
          curX = bestAlt.x;
          curY = bestAlt.y;
          curSize = bestAlt.size;
          bestMap = bestAlt.map;
          bestVariant = '96-20260520';
          gainReport = bestAlt.report;
        }
      }
    }

    // Post-gain false-positive guard: reject textured/specular highlights where reverse-alpha
    // creates an inverted dark star or clips dark pixels without flattening a real sparkle.
    if (!k.isPrimaryCatalog) {
      const tinySub32Noise = curSize <= 32 && Math.min(width, height) >= 700 && (gainReport.alphaGain <= 0.42 || bestGr < 0.25 || bestConf < 0.68);
      const tooWeakGradient = bestGr < 0.06;
      const noiseFloorAlpha = gainReport.peakAlpha < 0.075 && bestGr < 0.18;
      const createsDarkGhost = gainReport.residualOriented < -0.30 && bestConf < 0.82;
      const weakGradHighClip = bestGr < 0.12 && (gainReport.clippedRatio > 0.12 || gainReport.residualOriented < -0.18);
      const unexplainedPatch = (gainReport.penalty ?? 0) > 0.85 && bestConf < 0.75;
      const halfStraddleFailed = k.halfStraddleOnly && (
        ((gainReport.beforeOriented ?? 0) - Math.abs(gainReport.residualOriented)) < 0.18 ||
        Math.abs(gainReport.residualOriented) > 0.12 ||
        gainReport.clippedRatio > 0.05
      );
      if (tinySub32Noise || tooWeakGradient || noiseFloorAlpha || createsDarkGhost || weakGradHighClip || unexplainedPatch || halfStraddleFailed) {
        continue;
      }
    }

    detections.push({
      confidence: bestConf,
      spatialScore: bestSp,
      gradientScore: bestGr,
      needsInpaintFallback: gainReport.needsInpaintFallback,
      peakAlpha: gainReport.peakAlpha,
      alphaMap: bestMap,
      config: {
        x: curX,
        y: curY,
        width: curSize,
        height: curSize,
        logoSize: curSize,
        marginRight: width - curX - curSize,
        marginBottom: height - curY - curSize,
        variant: bestVariant,
        alphaGain: gainReport.alphaGain,
        logoValue: 255
      }
    });
  }

  // Ink-clean catalog anchor check for light paper documents where bold black text cuts across the sparkle
  for (const cfg of catalogConfigs) {
    if (detections.length >= maxWatermarks) break;
    if (cfg.logoSize !== 48 && cfg.logoSize !== 96) continue;
    const s = cfg.logoSize;
    const ax = width - cfg.marginRight - s;
    const ay = height - cfg.marginBottom - s;
    if (ax < 1 || ay < 1 || ax + s + 1 > width || ay + s + 1 > height) continue;
    const rx = ax - zx0;
    const ry = ay - zy0;
    if (rx < 0 || ry < 0 || rx + s > zoneW || ry + s > zoneH) continue;
    const covered = detections.some((d) => Math.hypot((d.config.x + d.config.width / 2) - (ax + s / 2), (d.config.y + d.config.height / 2) - (ay + s / 2)) < s * 0.65);
    if (covered) continue;

    const { alphaMap: stdMap, tplEdges } = await getTemplateDescriptor(s, s <= 52 ? '48' : '96');
    let dotClean = 0;
    let normClean = 0;
    const { ptR, ptC, ptGx, ptGy, ptMag, len, norm: totalEdgeNorm } = tplEdges;
    for (let k = 0; k < len; k++) {
      const zr = ry + ptR[k];
      const zc = rx + ptC[k];
      if (zr < 1 || zr >= zoneH - 1 || zc < 1 || zc >= zoneW - 1) continue;
      const zi = zr * zoneW + zc;
      const vMin = Math.min(zoneGray[zi], zoneGray[zi - 1], zoneGray[zi + 1], zoneGray[zi - zoneW], zoneGray[zi + zoneW]);
      if (vMin < 0.55) continue;
      normClean += ptMag[k];
      dotClean += zoneWx[zi] * ptGx[k] + zoneWy[zi] * ptGy[k];
    }
    const oeClean = normClean >= totalEdgeNorm * 0.38 ? (dotClean / normClean) : 0;
    if (oeClean < 0.28) continue;

    let cSum = 0, cCnt = 0, oSum = 0, oCnt = 0;
    for (let r = 0; r < s; r++) {
      const rowBase = (ry + r) * zoneW + rx;
      for (let c = 0; c < s; c++) {
        const v = zoneGray[rowBase + c];
        if (v < 0.55) continue;
        const a = Math.abs(stdMap[r * s + c]);
        if (a >= 0.20) { cSum += v; cCnt++; }
        else if (a <= 0.02) { oSum += v; oCnt++; }
      }
    }
    if (cCnt === 0 || oCnt === 0 || (cSum / cCnt) <= (oSum / oCnt) + 0.008) continue;

    const altMap = await getGeminiAlphaMap(s, s <= 52 ? '96-20260520' : cfg.variant);
    const rep = options.autoGain !== false
      ? analyzeAlphaGainAndResidual(rgba, width, height, ax, ay, s, altMap, 255)
      : { alphaGain: 1.0, peakAlpha: 0.35, beforeOriented: oeClean, residualOriented: 0, clippedRatio: 0, penalty: 0, needsInpaintFallback: false };
    const supp = (rep.beforeOriented ?? oeClean) - Math.abs(rep.residualOriented ?? 0);
    if (!rep.needsInpaintFallback && supp >= 0.14 && Math.abs(rep.residualOriented ?? 0) <= 0.10 && (rep.clippedRatio ?? 0) <= 0.02 && (rep.penalty ?? 0) <= 0.08) {
      detections.push({
        confidence: Number(Math.max(0.35, oeClean * 0.96).toFixed(4)),
        spatialScore: Number(((cSum / cCnt) - (oSum / oCnt)).toFixed(4)),
        gradientScore: Number(oeClean.toFixed(4)),
        needsInpaintFallback: false,
        peakAlpha: rep.peakAlpha,
        alphaMap: altMap,
        config: {
          x: ax,
          y: ay,
          width: s,
          height: s,
          logoSize: s,
          marginRight: cfg.marginRight,
          marginBottom: cfg.marginBottom,
          variant: s <= 52 ? '96-20260520' : cfg.variant,
          alphaGain: rep.alphaGain,
          logoValue: 255
        }
      });
    }
  }

  const result = {
    detected: detections.length > 0,
    count: detections.length,
    primary: detections[0] || primary,
    detections,
    fallbackConfig: primary.config,
    fallbackAlphaMap: primary.alphaMap
  };
  if (detectCache.size >= 24) {
    detectCache.delete(detectCache.keys().next().value);
  }
  detectCache.set(cacheKey, {
    ...result,
    detections: result.detections.map((d) => ({ ...d, config: { ...d.config } }))
  });
  return result;
}
