// Canvas side of the in-page receipt scanner, phase 1 (design.md 8.1 영수증 스캔). Loaded only with the
// scanner (dynamic import). Every canvas made here must be released with releaseCanvas when the scanner closes.
import { canvasToJpeg, grayPreviewPixels, markPrepared, releaseCanvas, JPEG_QUALITY, MAX_LONG_SIDE, MAX_SHORT_SIDE } from "./images";
import { detectQuad, quadOutputSize, scaleQuad, toGray, warpQuad, type Quad } from "./scanGeometry";

/** Working resolution cap of the source photo (memory on low-end phones: 8 MP x 4 bytes = 32 MB). */
export const SOURCE_MAX_PIXELS = 8_000_000;
/** Detection runs on a copy with this long side. */
export const DETECT_LONG_SIDE = 400;
/** On-screen copy used for corner adjustment and previews. */
export const VIEW_LONG_SIDE = 1000;

export interface ScanSource {
  /** Upright photo at working resolution. */
  full: HTMLCanvasElement;
  /** Same photo, long side <= VIEW_LONG_SIDE (for the screen). */
  view: HTMLCanvasElement;
  /** full size / view size. */
  scale: number;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function drawScaled(src: CanvasImageSource, sw: number, sh: number, longSide: number): HTMLCanvasElement {
  const s = Math.min(1, longSide / Math.max(sw, sh));
  const c = makeCanvas(Math.max(1, Math.round(sw * s)), Math.max(1, Math.round(sh * s)));
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

/** Decode a camera photo upright (EXIF applied) at working resolution. Throws when the browser cannot decode it. */
export async function loadSource(file: Blob): Promise<ScanSource> {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const s = Math.min(1, Math.sqrt(SOURCE_MAX_PIXELS / (bmp.width * bmp.height)));
    const w = Math.max(1, Math.round(bmp.width * s));
    const h = Math.max(1, Math.round(bmp.height * s));
    const full = makeCanvas(w, h);
    const ctx = full.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const view = drawScaled(full, w, h, VIEW_LONG_SIDE);
    return { full, view, scale: w / view.width };
  } finally {
    bmp.close();
  }
}

export function releaseSource(s: ScanSource | null | undefined) {
  if (!s) return;
  releaseCanvas(s.full);
  releaseCanvas(s.view);
}

/** Find the receipt corners (in VIEW coordinates), or null. */
export function detectCorners(s: ScanSource): Quad | null {
  const small = drawScaled(s.view, s.view.width, s.view.height, DETECT_LONG_SIDE);
  try {
    const img = small.getContext("2d")!.getImageData(0, 0, small.width, small.height);
    const q = detectQuad(toGray(img.data, small.width, small.height), small.width, small.height);
    return q ? scaleQuad(q, s.view.width / small.width, s.view.height / small.height) : null;
  } catch {
    return null;
  } finally {
    releaseCanvas(small);
  }
}

/** Perspective-correct crop of `src` by `quad` (in src coordinates) into a new canvas. */
export function warpCanvas(src: HTMLCanvasElement, quad: Quad, caps?: { short: number; long: number }): HTMLCanvasElement {
  const { width, height } = quadOutputSize(quad, caps);
  const data = src.getContext("2d")!.getImageData(0, 0, src.width, src.height).data;
  const out = makeCanvas(width, height);
  const pixels = warpQuad(data, src.width, src.height, quad, width, height);
  out.getContext("2d")!.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  return out;
}

/** Draw a greyscale-processing preview (display only) of `src` into `target`, long side <= maxSide. */
export function drawGrayPreview(src: HTMLCanvasElement, target: HTMLCanvasElement, maxSide = VIEW_LONG_SIDE) {
  const s = Math.min(1, maxSide / Math.max(src.width, src.height));
  target.width = Math.max(1, Math.round(src.width * s));
  target.height = Math.max(1, Math.round(src.height * s));
  const ctx = target.getContext("2d")!;
  ctx.drawImage(src, 0, 0, target.width, target.height);
  const img = ctx.getImageData(0, 0, target.width, target.height);
  grayPreviewPixels(img.data);
  ctx.putImageData(img, 0, 0);
}

/** Final page: crop the FULL-resolution photo (quad given in view coordinates), colour JPEG for upload. */
export async function exportPage(s: ScanSource, viewQuad: Quad, pageNo: number): Promise<File> {
  // Same caps as a normal upload (images.ts), so the file passes through prepareFile unchanged.
  const caps = { short: MAX_SHORT_SIDE, long: MAX_LONG_SIDE };
  const warped = warpCanvas(s.full, scaleQuad(viewQuad, s.scale), caps);
  try {
    const blob = await canvasToJpeg(warped, JPEG_QUALITY);
    const file = new File([blob], `scan-${Date.now()}-${pageNo}.jpg`, { type: "image/jpeg" });
    markPrepared(file);
    return file;
  } finally {
    releaseCanvas(warped);
  }
}
