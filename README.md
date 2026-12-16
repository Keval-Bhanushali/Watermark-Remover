# Gemini ClearStudio

Local, quality-preserving Gemini watermark remover for **images** and **long videos** (`1080p` / `4K` / multi-hour).

## How Quality Is Preserved

1. **Images (Reverse Alpha Blending + Strict ROI Isolation)**
   - For standard Gemini sparkle watermarks (`48×48`, `96×96`, scaled, and official Gemini layout variants), the watermark was applied via alpha compositing:
     $$\text{watermarked} = \alpha \cdot \text{logo} + (1 - \alpha) \cdot \text{original}$$
   - We algebraically invert the blend strictly on pixels where $\alpha > \text{threshold}$:
     $$\text{original} = \frac{\text{watermarked} - \alpha \cdot \text{logo}}{1 - \alpha}$$
   - **100% of pixels outside the watermark silhouette remain bit-for-bit untouched** (`PSNR = Infinity`), and exports default to lossless PNG / lossless WebP (or Q=100 4:4:4 JPEG if matching original format).

2. **Long Videos (Constant-Memory FFmpeg Streaming + Native C/SIMD `lut2`)**
   - Avoids loading videos into browser or Node RAM. Processes arbitrarily long videos at constant memory using an FFmpeg filtergraph:
     - Samples evenly spaced frames via fast keyframe seeking (`-ss`) in ~1–3 seconds to detect the Gemini sparkle OR extract a temporal static semi-transparent matte (e.g., `"Veo"` text overlays).
     - Runs reverse-alpha lookup (`lut2`) **only on an even-aligned crop** around the watermark, masks it back onto the native YUV frame (`alphamerge` + `overlay`), leaving all pixels outside the mask untouched in native YUV.
     - Copies audio and subtitle streams bit-for-bit (`-c:a copy -c:s copy`) and preserves color range, primaries, transfer, and metadata.
     - Offers **Visually Lossless** (`x264/x265 CRF 14`), **Apple Hardware Fast** (`VideoToolbox`, 150+ FPS on Apple Silicon for multi-hour 4K videos), and **True Mathematical Lossless** (`libx264 -qp 0` / `FFV1` / `ProRes 422 HQ`).

## Quick Start

### Web Studio UI
```bash
npm start
```
Then open `http://127.0.0.1:4321` in your browser.
- Drag & drop images or videos, or click **Pick Local Disk File (Fastest for Huge Videos)** for zero-copy streaming of multi-GB videos directly from disk.

### CLI (Single File, Batch Folder, or Long Video)
```bash
# Single image (auto-detect, lossless PNG output)
node bin/cli.mjs photo.jpg

# Batch folder of images
node bin/cli.mjs ./my_gemini_images -o ./cleaned_images

# Long 4K video with Apple Hardware Fast VideoToolbox preset
node bin/cli.mjs long_video.mp4 --preset hardware-fast

# Long video with True Mathematical Lossless output
node bin/cli.mjs long_video.mp4 --preset lossless -o clean_lossless.mkv

# Custom box inpainting on specific time ranges (e.g. 0-15s and 45-70s)
node bin/cli.mjs video.mp4 --mode inpaint --x 1720 --y 980 --width 160 --height 64 --time 0-15,45-70
```

## License & Notices
MIT License. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for MIT attribution of the `bg_48.png`, `bg_96.png`, and `bg_96_20260520.png` Gemini alpha reference maps.
