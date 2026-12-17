import sharp from 'sharp';

const ENHANCE_PRESETS = {
  off: null,
  subtle: { stretchStrength: 0.30, vibrance: 0.14, contrast: 0.05, sharpenSigma: 0.65, sharpenM2: 1.05, casStrength: 0.22 },
  balanced: { stretchStrength: 0.45, vibrance: 0.24, contrast: 0.08, sharpenSigma: 0.75, sharpenM2: 1.35, casStrength: 0.35 },
  vivid: { stretchStrength: 0.60, vibrance: 0.34, contrast: 0.12, sharpenSigma: 0.85, sharpenM2: 1.65, casStrength: 0.46 }
};

export function resolveEnhancePreset(strength = 'balanced') {
  if (strength === false || strength === 'off' || strength === 'none') return null;
  return ENHANCE_PRESETS[strength] || ENHANCE_PRESETS.balanced;
}

/**
 * Analyze luminance histogram across RGB/RGBA pixels (ignoring transparent alpha===0 pixels).
 * Computes safe adaptive auto-levels, gamma exposure lift, and contrast adjustments.
 */
export function analyzeToneStats(rgba, pixelCount, stride = 4) {
  const hist = new Uint32Array(256);
  let valid = 0;
  let lumSum = 0;

  // Sample up to ~200k pixels evenly for O(1) fast stats even on 4K images
  const step = Math.max(1, Math.floor(pixelCount / 200_000));
  for (let i = 0; i < pixelCount; i += step) {
    const j = i * stride;
    if (stride === 4 && rgba[j + 3] < 16) continue;
    const lum = Math.min(255, Math.max(0, Math.round(0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2])));
    hist[lum]++;
    lumSum += lum;
    valid++;
  }

  if (valid === 0) {
    return { p1: 0, p50: 128, p99: 255, meanLum: 128, lowCut: 0, highCut: 255, gamma: 1.0 };
  }

  const p1Target = valid * 0.008;
  const p50Target = valid * 0.5;
  const p99Target = valid * 0.992;

  let acc = 0, p1 = 0, p50 = 128, p99 = 255;
  let gotP1 = false, gotP50 = false;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (!gotP1 && acc >= p1Target) { p1 = v; gotP1 = true; }
    if (!gotP50 && acc >= p50Target) { p50 = v; gotP50 = true; }
    if (acc >= p99Target) { p99 = v; break; }
  }

  const meanLum = lumSum / valid;
  // Keep black anchor conservative (<=10) so dark anti-aliased text/Gujarati strokes never crush or blob
  const alreadyFullRange = p1 <= 20 && p99 >= 238;
  const lowCut = alreadyFullRange ? 0 : Math.min(10, Math.max(0, p1));
  const highCut = alreadyFullRange ? 255 : Math.max(222, Math.min(255, p99));

  // Adaptive exposure gamma lift only if scene is genuinely dark (<106)
  let gamma = 1.0;
  if (p50 > 8 && p50 < 106) {
    gamma = Math.max(0.86, Math.min(1.0, Math.log(0.45) / Math.log(p50 / 255)));
  }

  return { p1, p50, p99, meanLum, lowCut, highCut, gamma, alreadyFullRange };
}

export function resolveScaleFactor(upscale) {
  if (upscale === true) return 2;
  const n = Number(upscale);
  if (n === 2 || n === 3) return n;
  return 1;
}

/**
 * Automatically improve image brightness, contrast, colors (natural vibrance),
 * and text/edge sharpness while preserving alpha channel transparency and crisp small glyphs.
 */
export async function enhanceImageRgba(rgba, width, height, options = {}) {
  const preset = resolveEnhancePreset(options.enhanceStrength ?? (options.autoEnhance === false ? 'off' : 'balanced'));
  const scaleFactor = resolveScaleFactor(options.upscale);
  if (!preset && scaleFactor === 1) {
    return { rgba, width, height, applied: false };
  }

  const work = new Uint8ClampedArray(rgba);
  const pxCount = width * height;

  let hasPartialAlpha = false;
  if (preset) {
    const stats = analyzeToneStats(work, pxCount, 4);
    const span = Math.max(140, stats.highCut - stats.lowCut);
    const stretchStr = stats.alreadyFullRange ? 0 : preset.stretchStrength;
    const lut = new Uint8Array(256);
    const gamma = 1.0 + (stats.gamma - 1.0) * preset.stretchStrength;
    // Keep contrast gentle on full-range text/poster graphics so thin curved strokes stay open and clean
    const cGain = 1.0 + (stats.alreadyFullRange ? preset.contrast * 0.4 : preset.contrast);

    for (let v = 0; v < 256; v++) {
      const norm = Math.max(0, Math.min(1, (v - stats.lowCut) / span));
      const stretched = Math.pow(norm, gamma);
      const blended = (v / 255) * (1 - stretchStr) + stretched * stretchStr;
      const s = 0.5 + (blended - 0.5) * cGain;
      const finalVal = Math.max(0, Math.min(1, s));
      lut[v] = Math.round(finalVal * 255);
    }

    // Apply tone LUT + selective natural vibrance (protects already saturated tones!)
    const vib = preset.vibrance;
    for (let i = 0; i < pxCount; i++) {
      const j = i * 4;
      const alphaVal = work[j + 3];
      if (alphaVal < 252) hasPartialAlpha = true;
      if (alphaVal === 0) continue;

      let r = lut[work[j]];
      let g = lut[work[j + 1]];
      let b = lut[work[j + 2]];

      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      // Boost muted/mid colors smoothly without over-saturating already vivid reds/greens
      const vibFactor = 1.0 + vib * (1.0 - sat * 0.75);

      work[j] = clampByte(lum + (r - lum) * vibFactor);
      work[j + 1] = clampByte(lum + (g - lum) * vibFactor);
      work[j + 2] = clampByte(lum + (b - lum) * vibFactor);
    }
  }

  // Use sharp/libvips for crisp text-aware unsharp masking & optional 2x/3x HD Lanczos3 upscale
  let targetW = width;
  let targetH = height;
  let pipeline = sharp(Buffer.from(work.buffer, work.byteOffset, work.byteLength), {
    raw: { width, height, channels: 4 }
  });

  if (scaleFactor > 1) {
    targetW = width * scaleFactor;
    targetH = height * scaleFactor;
    pipeline = pipeline.resize(targetW, targetH, { kernel: sharp.kernel.lanczos3 });
  }

  if (preset) {
    const sigmaScale = scaleFactor === 3 ? 1.45 : scaleFactor === 2 ? 1.25 : 1.0;
    const m2Scale = scaleFactor === 3 ? 1.15 : scaleFactor === 2 ? 1.1 : 1.0;
    const sharpPipe = pipeline.clone().removeAlpha().sharpen({
      sigma: preset.sharpenSigma * sigmaScale,
      m1: 0.35,
      m2: preset.sharpenM2 * m2Scale,
      x1: 2.0,
      y2: 8,
      y3: 12
    });

    if (!hasPartialAlpha) {
      // Fast single-pass path for opaque images (JPG/WebP/opaque PNG): avoids duplicating the 2x/3x Lanczos3 pass
      const { data: rgbBuf } = await sharpPipe.raw().toBuffer({ resolveWithObject: true });
      const total = targetW * targetH;
      const out = new Uint8ClampedArray(total * 4);
      for (let i = 0, s = 0, d = 0; i < total; i++, s += 3, d += 4) {
        out[d] = rgbBuf[s];
        out[d + 1] = rgbBuf[s + 1];
        out[d + 2] = rgbBuf[s + 2];
        out[d + 3] = 255;
      }
      return { rgba: out, width: targetW, height: targetH, applied: true };
    }

    // Alpha-preserving path when transparent pixels exist (e.g. background removal or transparent PNG)
    const { data: rgbBuf } = await sharpPipe.clone().raw().toBuffer({ resolveWithObject: true });
    const { data: fullBuf } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    const out = new Uint8ClampedArray(fullBuf);
    for (let i = 0; i < targetW * targetH; i++) {
      const a = out[i * 4 + 3];
      if (a > 8) {
        out[i * 4] = rgbBuf[i * 3];
        out[i * 4 + 1] = rgbBuf[i * 3 + 1];
        out[i * 4 + 2] = rgbBuf[i * 3 + 2];
      }
    }
    return { rgba: out, width: targetW, height: targetH, applied: true };
  }

  const { data: scaledBuf } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  return { rgba: new Uint8ClampedArray(scaledBuf), width: targetW, height: targetH, applied: true };
}

/**
 * Compute adaptive FFmpeg video enhancement filter chain (eq + Contrast Adaptive Sharpen)
 * directly from sampled video frames.
 */
export function buildVideoEnhanceFilterSpec(frames, roiWidth, roiHeight, options = {}) {
  const preset = resolveEnhancePreset(options.enhanceStrength ?? (options.autoEnhance === false ? 'off' : 'balanced'));
  if (!preset) return null;

  let stats = { p1: 8, p50: 120, p99: 245, lowCut: 8, highCut: 245, gamma: 1.0 };
  if (Array.isArray(frames) && frames.length > 0) {
    const mid = frames[Math.floor(frames.length / 2)];
    stats = analyzeToneStats(mid, roiWidth * roiHeight, 4);
  }

  const contrast = Number((1.0 + preset.contrast * 0.65).toFixed(3));
  const saturation = Number((1.0 + preset.vibrance * 0.42).toFixed(3));
  const gamma = Number((1.0 + (stats.gamma - 1.0) * preset.stretchStrength).toFixed(3));
  const brightness = stats.p50 < 95 ? Number(Math.min(0.04, (95 - stats.p50) / 1500).toFixed(3)) : 0;

  return {
    filterStr: `eq=contrast=${contrast}:saturation=${saturation}:gamma=${gamma}:brightness=${brightness},cas=strength=${preset.casStrength}`,
    contrast,
    saturation,
    gamma,
    brightness,
    casStrength: preset.casStrength
  };
}

function clampByte(v) {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}
