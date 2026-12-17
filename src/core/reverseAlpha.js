import { ALPHA_NOISE_FLOOR, ALPHA_THRESHOLD, MAX_ALPHA } from './alphaCatalog.js';

/**
 * Apply reverse alpha blending strictly inside `region` where signalAlpha >= ALPHA_THRESHOLD.
 * All pixels outside the watermark mask remain 100% bit-identical.
 *
 * Forward Gemini formula: watermarked = alpha * logo + (1 - alpha) * original
 * Inverse solution:       original    = (watermarked - alpha * logo) / (1 - alpha)
 */
function validateReverseAlphaInputs(rgba, imgW, imgH, region, alphaMap) {
  if (!rgba || typeof rgba.length !== 'number') return 'Invalid RGBA pixel buffer.';
  if (!Number.isInteger(imgW) || !Number.isInteger(imgH) || imgW <= 0 || imgH <= 0) {
    return `Invalid image dimensions: ${imgW}x${imgH}`;
  }
  if (rgba.length < imgW * imgH * 4) {
    return `RGBA buffer too small (${rgba.length}) for ${imgW}x${imgH}x4.`;
  }
  if (!region || !Number.isFinite(region.x) || !Number.isFinite(region.y) ||
      !Number.isFinite(region.width) || !Number.isFinite(region.height) ||
      region.width <= 0 || region.height <= 0) {
    return 'Invalid region dimensions.';
  }
  const w = Math.floor(region.width);
  const h = Math.floor(region.height);
  if (!alphaMap || typeof alphaMap.length !== 'number' || alphaMap.length < w * h) {
    return `Alpha map length (${alphaMap?.length ?? 0}) smaller than region ${w}x${h}.`;
  }
  return null;
}

export function applyReverseAlpha(rgba, imgW, imgH, region, alphaMap, options = {}) {
  const err = validateReverseAlphaInputs(rgba, imgW, imgH, region, alphaMap);
  if (err) {
    return { modifiedPixels: 0, activeMask: new Uint8Array(0), valid: false, reason: err };
  }

  const x = Math.round(region.x);
  const y = Math.round(region.y);
  const width = Math.floor(region.width);
  const height = Math.floor(region.height);
  const alphaGain = Number.isFinite(options.alphaGain) && options.alphaGain > 0 ? Math.min(options.alphaGain, 3.0) : 1.0;
  const fallbackLogo = Number.isFinite(options.logoValue) ? options.logoValue : 255;
  const logoR = options.logoRgb && Number.isFinite(options.logoRgb[0]) ? options.logoRgb[0] : fallbackLogo;
  const logoG = options.logoRgb && Number.isFinite(options.logoRgb[1]) ? options.logoRgb[1] : fallbackLogo;
  const logoB = options.logoRgb && Number.isFinite(options.logoRgb[2]) ? options.logoRgb[2] : fallbackLogo;
  const logoPerPixel = options.logoMap || null; // optional Float32Array(width*height*3)

  let modifiedPixels = 0;
  const activeMask = new Uint8Array(width * height);

  for (let row = 0; row < height; row++) {
    const iy = y + row;
    if (iy < 0 || iy >= imgH) continue;

    for (let col = 0; col < width; col++) {
      const ix = x + col;
      if (ix < 0 || ix >= imgW) continue;

      const aIdx = row * width + col;
      const rawAlpha = alphaMap[aIdx];
      if (!Number.isFinite(rawAlpha)) continue;
      const alphaMag = Math.abs(rawAlpha);
      const signalAlpha = Math.max(0, alphaMag - ALPHA_NOISE_FLOOR) * alphaGain;
      if (signalAlpha < ALPHA_THRESHOLD) continue;

      const imgIdx = (iy * imgW + ix) * 4;
      // Preserve fully transparent pixels without introducing RGB noise
      if (rgba[imgIdx + 3] === 0) continue;

      const alpha = Math.min(alphaMag * alphaGain, MAX_ALPHA);
      const oneMinusAlpha = 1.0 - alpha;
      if (oneMinusAlpha <= 1e-4) continue;

      let lR = rawAlpha < 0 ? 0 : logoR;
      let lG = rawAlpha < 0 ? 0 : logoG;
      let lB = rawAlpha < 0 ? 0 : logoB;
      if (logoPerPixel && logoPerPixel.length >= (aIdx + 1) * 3) {
        const mr = logoPerPixel[aIdx * 3];
        const mg = logoPerPixel[aIdx * 3 + 1];
        const mb = logoPerPixel[aIdx * 3 + 2];
        if (Number.isFinite(mr) && Number.isFinite(mg) && Number.isFinite(mb)) {
          lR = mr; lG = mg; lB = mb;
        }
      }

      const r = (rgba[imgIdx] - alpha * lR) / oneMinusAlpha;
      const g = (rgba[imgIdx + 1] - alpha * lG) / oneMinusAlpha;
      const b = (rgba[imgIdx + 2] - alpha * lB) / oneMinusAlpha;
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;

      rgba[imgIdx] = clampByte(r);
      rgba[imgIdx + 1] = clampByte(g);
      rgba[imgIdx + 2] = clampByte(b);
      activeMask[aIdx] = 1;
      modifiedPixels++;
    }
  }

  // Optional gentle JPEG-artifact de-ringing strictly on boundary pixels (alpha > 0.08)
  if (options.deRing && modifiedPixels > 0) {
    applyMaskEdgeDeRing(rgba, imgW, imgH, { x, y, width, height }, alphaMap, alphaGain, activeMask);
  }

  return { modifiedPixels, activeMask, valid: true };
}

/**
 * Light chroma-safe edge artifact polish strictly on watermark pixels when JPEG compression
 * created faint mosquito halos around the sparkle edge. Never touches mask==0 pixels.
 */
function applyMaskEdgeDeRing(rgba, imgW, imgH, region, alphaMap, alphaGain, activeMask) {
  const { x, y, width, height } = region;
  const copy = new Uint8ClampedArray(width * height * 4);

  for (let row = 0; row < height; row++) {
    const iy = y + row;
    if (iy < 0 || iy >= imgH) continue;
    for (let col = 0; col < width; col++) {
      const ix = x + col;
      if (ix < 0 || ix >= imgW) continue;
      const src = (iy * imgW + ix) * 4;
      const dst = (row * width + col) * 4;
      copy[dst] = rgba[src];
      copy[dst + 1] = rgba[src + 1];
      copy[dst + 2] = rgba[src + 2];
    }
  }

  for (let row = 1; row < height - 1; row++) {
    const iy = y + row;
    if (iy < 1 || iy >= imgH - 1) continue;
    for (let col = 1; col < width - 1; col++) {
      const ix = x + col;
      if (ix < 1 || ix >= imgW - 1) continue;
      const aIdx = row * width + col;
      if (!activeMask[aIdx]) continue;
      const alpha = Math.min(Math.abs(alphaMap[aIdx]) * alphaGain, MAX_ALPHA);
      if (alpha < 0.012) continue;

      const cIdx = aIdx * 4;
      const cr = copy[cIdx];
      const cg = copy[cIdx + 1];
      const cb = copy[cIdx + 2];

      const isTopoEdge =
        !activeMask[(row - 1) * width + col] ||
        !activeMask[(row + 1) * width + col] ||
        !activeMask[row * width + (col - 1)] ||
        !activeMask[row * width + (col + 1)];
      const isOuterEdge = alpha <= 0.24 || isTopoEdge;
      let wr = 0, wg = 0, wb = 0, wSum = 0;
      const rad = isOuterEdge ? 2 : 1;
      for (let dy = -rad; dy <= rad; dy++) {
        const nr = row + dy;
        if (nr < 0 || nr >= height) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const nc = col + dx;
          if (nc < 0 || nc >= width) continue;
          const nMaskIdx = nr * width + nc;
          const nIdx = nMaskIdx * 4;
          const dr = copy[nIdx] - cr;
          const dg = copy[nIdx + 1] - cg;
          const db = copy[nIdx + 2] - cb;
          const colorDist2 = (dr * dr + dg * dg + db * db) / 3;
          let w = Math.exp(-colorDist2 / (2 * 24 * 24));
          if (isOuterEdge && !activeMask[nMaskIdx]) {
            w *= 3.0;
          }
          wr += copy[nIdx] * w;
          wg += copy[nIdx + 1] * w;
          wb += copy[nIdx + 2] * w;
          wSum += w;
        }
      }

      if (wSum > 0) {
        const blend = isOuterEdge ? 0.72 : Math.min(0.45, alpha * 0.55);
        const outIdx = (iy * imgW + ix) * 4;
        rgba[outIdx] = clampByte(cr * (1 - blend) + (wr / wSum) * blend);
        rgba[outIdx + 1] = clampByte(cg * (1 - blend) + (wg / wSum) * blend);
        rgba[outIdx + 2] = clampByte(cb * (1 - blend) + (wb / wSum) * blend);
      }
    }
  }
}

/**
 * Forward-composite a synthetic watermark (useful for testing round-trip lossless recovery).
 */
export function applySyntheticWatermark(rgba, imgW, imgH, region, alphaMap, options = {}) {
  const { x, y, width, height } = region;
  const alphaGain = options.alphaGain ?? 1.0;
  const logoValue = options.logoValue ?? 255;

  for (let row = 0; row < height; row++) {
    const iy = y + row;
    if (iy < 0 || iy >= imgH) continue;
    for (let col = 0; col < width; col++) {
      const ix = x + col;
      if (ix < 0 || ix >= imgW) continue;
      const rawA = Math.abs(alphaMap[row * width + col]);
      const sig = Math.max(0, rawA - ALPHA_NOISE_FLOOR) * alphaGain;
      if (sig < ALPHA_THRESHOLD) continue;
      const a = Math.min(rawA * alphaGain, MAX_ALPHA);
      const idx = (iy * imgW + ix) * 4;
      for (let c = 0; c < 3; c++) {
        rgba[idx + c] = clampByte(a * logoValue + (1 - a) * rgba[idx + c]);
      }
    }
  }
}

/**
 * Compute exact pixel-preservation & PSNR report comparing original vs cleaned buffers.
 */
export function computePreservationReport(beforeRgba, afterRgba, width, height, region) {
  const totalPixels = width * height;
  let outsideModified = 0;
  let insideModified = 0;
  let outsideSqErr = 0;

  const rx0 = region ? region.x : -1;
  const ry0 = region ? region.y : -1;
  const rx1 = region ? region.x + region.width : -1;
  const ry1 = region ? region.y + region.height : -1;

  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const idx = (py * width + px) * 4;
      const dr = beforeRgba[idx] - afterRgba[idx];
      const dg = beforeRgba[idx + 1] - afterRgba[idx + 1];
      const db = beforeRgba[idx + 2] - afterRgba[idx + 2];
      const changed = dr !== 0 || dg !== 0 || db !== 0;
      const inside = px >= rx0 && px < rx1 && py >= ry0 && py < ry1;

      if (inside) {
        if (changed) insideModified++;
      } else if (changed) {
        outsideModified++;
        outsideSqErr += dr * dr + dg * dg + db * db;
      }
    }
  }

  const outsideCount = totalPixels - (region ? region.width * region.height : 0);
  const outsideMse = outsideCount > 0 ? outsideSqErr / (outsideCount * 3) : 0;
  const outsidePsnr = outsideMse === 0 ? Infinity : 10 * Math.log10((255 * 255) / outsideMse);

  return {
    totalPixels,
    insideModifiedPixels: insideModified,
    outsideModifiedPixels: outsideModified,
    untouchedRatio: Number((((totalPixels - insideModified - outsideModified) / totalPixels) * 100).toFixed(4)),
    outsidePsnr: outsidePsnr === Infinity ? 'Infinity (Bit-Exact)' : Number(outsidePsnr.toFixed(2))
  };
}

function clampByte(v) {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}
