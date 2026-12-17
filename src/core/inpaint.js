/**
 * Edge-aware inward fast-marching + iterative harmonic diffusion inpainting.
 * Strictly modifies pixels where `mask[i] > 0`, leaving all surrounding pixels bit-identical.
 */

export function inpaintMaskedRegion(rgba, width, height, mask, bounds = null, options = {}) {
  if (!rgba || typeof rgba.length !== 'number' || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { modifiedPixels: 0, status: 'invalid_input', reason: 'Invalid pixel buffer or image dimensions.' };
  }
  if (rgba.length < width * height * 4) {
    return { modifiedPixels: 0, status: 'invalid_input', reason: `RGBA buffer too small (${rgba.length}) for ${width}x${height}x4.` };
  }
  if (!mask || typeof mask.length !== 'number' || mask.length < width * height) {
    return { modifiedPixels: 0, status: 'invalid_input', reason: 'Mask buffer missing or smaller than image dimensions.' };
  }
  if (bounds && (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height))) {
    return { modifiedPixels: 0, status: 'invalid_bounds', reason: 'Bounds contain non-finite coordinates.' };
  }

  const x0 = Math.max(0, Math.floor(bounds ? bounds.x : 0));
  const y0 = Math.max(0, Math.floor(bounds ? bounds.y : 0));
  const x1 = Math.min(width, Math.ceil(bounds ? bounds.x + bounds.width : width));
  const y1 = Math.min(height, Math.ceil(bounds ? bounds.y + bounds.height : height));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return { modifiedPixels: 0, status: 'invalid_bounds', reason: 'Region bounds do not intersect image.' };

  // Pad by 3px border around ROI for clean boundary lookups and gradient orientation
  const px0 = Math.max(0, x0 - 3);
  const py0 = Math.max(0, y0 - 3);
  const px1 = Math.min(width, x1 + 3);
  const py1 = Math.min(height, y1 + 3);
  const pw = px1 - px0;
  const ph = py1 - py0;

  const bufR = new Float32Array(pw * ph);
  const bufG = new Float32Array(pw * ph);
  const bufB = new Float32Array(pw * ph);
  const state = new Uint8Array(pw * ph); // 0 = known, 1 = unknown

  let unknownCount = 0;
  for (let y = 0; y < ph; y++) {
    const gy = py0 + y;
    for (let x = 0; x < pw; x++) {
      const gx = px0 + x;
      const gIdx = gy * width + gx;
      const lIdx = y * pw + x;
      const rgbaIdx = gIdx * 4;
      bufR[lIdx] = rgba[rgbaIdx];
      bufG[lIdx] = rgba[rgbaIdx + 1];
      bufB[lIdx] = rgba[rgbaIdx + 2];
      if (mask[gIdx]) {
        state[lIdx] = 1;
        unknownCount++;
      }
    }
  }

  if (unknownCount === 0) return { modifiedPixels: 0, status: 'empty_mask', reason: 'No masked pixels to restore.' };
  if (unknownCount === pw * ph) {
    return { modifiedPixels: 0, status: 'failed', reason: 'Mask covers entire region with no known boundary pixels.' };
  }

  // Seed initial values via onion-peel directional gradient-guided propagation from boundary
  const filledOrder = [];
  const dx8 = [-1, 0, 1, -1, 1, -1, 0, 1];
  const dy8 = [-1, -1, -1, 0, 0, 1, 1, 1];
  const dist8 = [1.414, 1, 1.414, 1, 1, 1.414, 1, 1.414];

  let remaining = unknownCount;
  while (remaining > 0) {
    const layer = [];
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const idx = y * pw + x;
        if (state[idx] !== 1) continue;
        let hasKnown = false;
        for (let k = 0; k < 8; k++) {
          const nx = x + dx8[k];
          const ny = y + dy8[k];
          if (nx >= 0 && nx < pw && ny >= 0 && ny < ph && state[ny * pw + nx] === 0) {
            hasKnown = true;
            break;
          }
        }
        if (hasKnown) layer.push(idx);
      }
    }
    if (layer.length === 0) break;

    for (const idx of layer) {
      const x = idx % pw;
      const y = (idx - x) / pw;

      // Estimate local luminance gradient across known neighbors to bias along edges (isophote continuity)
      let sr = 0, sg = 0, sb = 0, wSum = 0;
      for (let k = 0; k < 8; k++) {
        const nx = x + dx8[k];
        const ny = y + dy8[k];
        if (nx < 0 || nx >= pw || ny < 0 || ny >= ph) continue;
        const nIdx = ny * pw + nx;
        if (state[nIdx] !== 0) continue;

        let w = 1.0 / dist8[k];
        // Slight directional preference if known pixel beyond neighbor aligns smoothly
        const bx = x + dx8[k] * 2;
        const by = y + dy8[k] * 2;
        if (bx >= 0 && bx < pw && by >= 0 && by < ph && state[by * pw + bx] === 0) {
          const bIdx = by * pw + bx;
          const d = Math.abs(bufR[nIdx] - bufR[bIdx]) + Math.abs(bufG[nIdx] - bufG[bIdx]) + Math.abs(bufB[nIdx] - bufB[bIdx]);
          w *= 1.0 / (1.0 + d * 0.03);
        }
        sr += bufR[nIdx] * w;
        sg += bufG[nIdx] * w;
        sb += bufB[nIdx] * w;
        wSum += w;
      }
      if (wSum > 0) {
        bufR[idx] = sr / wSum;
        bufG[idx] = sg / wSum;
        bufB[idx] = sb / wSum;
      }
      filledOrder.push(idx);
    }
    for (const idx of layer) {
      state[idx] = 0;
    }
    remaining -= layer.length;
  }

  // Fast Gauss-Seidel harmonic SOR smoothing strictly on the unknown pixels (border-safe)
  const iterations = Math.max(1, Math.min(200, Number.isFinite(options.iterations) ? Math.floor(options.iterations) : 44));
  const omega = 1.45;
  for (let iter = 0; iter < iterations; iter++) {
    for (let i = 0; i < filledOrder.length; i++) {
      const idx = filledOrder[i];
      const x = idx % pw;
      const y = (idx - x) / pw;

      let sumR = 0, sumG = 0, sumB = 0, nCnt = 0;
      if (x > 0) { sumR += bufR[idx - 1]; sumG += bufG[idx - 1]; sumB += bufB[idx - 1]; nCnt++; }
      if (x < pw - 1) { sumR += bufR[idx + 1]; sumG += bufG[idx + 1]; sumB += bufB[idx + 1]; nCnt++; }
      if (y > 0) { sumR += bufR[idx - pw]; sumG += bufG[idx - pw]; sumB += bufB[idx - pw]; nCnt++; }
      if (y < ph - 1) { sumR += bufR[idx + pw]; sumG += bufG[idx + pw]; sumB += bufB[idx + pw]; nCnt++; }
      if (nCnt === 0) continue;

      const inv = 1 / nCnt;
      bufR[idx] += omega * (sumR * inv - bufR[idx]);
      bufG[idx] += omega * (sumG * inv - bufG[idx]);
      bufB[idx] += omega * (sumB * inv - bufB[idx]);
    }
  }

  // Write back strictly inside masked pixels (preserving alpha channel)
  let modifiedPixels = 0;
  for (let i = 0; i < filledOrder.length; i++) {
    const idx = filledOrder[i];
    const x = idx % pw;
    const y = (idx - x) / pw;
    const gx = px0 + x;
    const gy = py0 + y;
    const gIdx = gy * width + gx;
    if (!mask[gIdx]) continue;

    const rgbaIdx = gIdx * 4;
    rgba[rgbaIdx] = clampByte(bufR[idx]);
    rgba[rgbaIdx + 1] = clampByte(bufG[idx]);
    rgba[rgbaIdx + 2] = clampByte(bufB[idx]);
    modifiedPixels++;
  }

  if (filledOrder.length === 0 || modifiedPixels === 0) {
    return { modifiedPixels: 0, status: 'failed', reason: 'Reconstruction failed: no reachable known boundary pixels.' };
  }

  return { modifiedPixels, status: 'ok', totalMasked: unknownCount };
}

/**
 * Helper to create a binary mask for a rectangular ROI.
 */
export function buildRectMask(width, height, rect) {
  const mask = new Uint8Array(width * height);
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      mask[y * width + x] = 1;
    }
  }
  return mask;
}

/**
 * Build a tight silhouette mask matching ONLY the Gemini sparkle (or extracted matte),
 * dilated by `dilatePx` (default 2px) to cover H.264 4:2:0 chroma subsampling bleed.
 * Returns { mask, bounds } where bounds tightly enclose the dilated mask.
 */
export function buildSparkleMask(imgW, imgH, region, alphaMap, options = {}) {
  const mask = new Uint8Array(imgW * imgH);
  const threshold = options.threshold ?? 0.025;
  const dilatePx = options.dilatePx ?? 2;
  const r2 = dilatePx * dilatePx + 1;

  let minX = imgW, minY = imgH, maxX = -1, maxY = -1;

  for (let row = 0; row < region.height; row++) {
    const gy = region.y + row;
    if (gy < 0 || gy >= imgH) continue;
    for (let col = 0; col < region.width; col++) {
      const gx = region.x + col;
      if (gx < 0 || gx >= imgW) continue;
      if (Math.abs(alphaMap[row * region.width + col]) < threshold) continue;

      for (let dy = -dilatePx; dy <= dilatePx; dy++) {
        const py = gy + dy;
        if (py < 0 || py >= imgH) continue;
        for (let dx = -dilatePx; dx <= dilatePx; dx++) {
          if (dx * dx + dy * dy > r2) continue;
          const px = gx + dx;
          if (px < 0 || px >= imgW) continue;
          mask[py * imgW + px] = 1;
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
      }
    }
  }

  const bounds = maxX >= minX
    ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
    : { ...region };

  return { mask, bounds };
}

function clampByte(v) {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}
