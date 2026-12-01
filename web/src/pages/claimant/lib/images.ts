// Client-side image preparation (design.md 6.11 화면, 8.1): the screen ONLY shrinks the upload — colour kept,
// short side <= 1600 and long side <= 4800, JPEG quality 0.9 (looser than the server caps 1100/4000 so long
// receipts are not blurred before the server's single processing pass). No strong correction here (greyscale,
// contrast and sharpening are done once by the server). PDFs are uploaded as-is.
// HEIC is converted when the browser can decode it; otherwise the user is asked to switch the camera setting.
export const MAX_SHORT_SIDE = 1600;
export const MAX_LONG_SIDE = 4800;
export const JPEG_QUALITY = 0.9;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export class PrepareError extends Error {
  constructor(public reason: "heic_unsupported" | "image_unreadable" | "file_type_not_allowed" | "file_too_large") {
    super(reason);
  }
}

const isHeic = (f: File) => /image\/hei[cf]/i.test(f.type) || /\.(heic|heif)$/i.test(f.name);

/** Target size within the upload caps (never upscales). Pure, unit-tested. */
export function uploadSize(width: number, height: number, short = MAX_SHORT_SIDE, long = MAX_LONG_SIDE): { width: number; height: number } {
  const scale = Math.min(1, short / Math.max(1, Math.min(width, height)), long / Math.max(1, Math.max(width, height)));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Files produced by the in-page scanner are already upright colour JPEGs within the caps; re-encoding them would
 * only add loss, so prepareFile passes them through.
 */
const prepared = new WeakSet<Blob>();
export const markPrepared = (b: Blob) => void prepared.add(b);

export async function prepareFile(file: File): Promise<{ blob: Blob; contentType: "image/jpeg" | "application/pdf" }> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    if (file.size > MAX_FILE_BYTES) throw new PrepareError("file_too_large");
    return { blob: file, contentType: "application/pdf" };
  }
  if (prepared.has(file) && file.type === "image/jpeg") {
    if (file.size > MAX_FILE_BYTES) throw new PrepareError("file_too_large");
    return { blob: file, contentType: "image/jpeg" };
  }
  if (!file.type.startsWith("image/") && !isHeic(file)) throw new PrepareError("file_type_not_allowed");
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new PrepareError(isHeic(file) ? "heic_unsupported" : "image_unreadable");
  }
  const { width: w, height: h } = uploadSize(bmp.width, bmp.height);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new PrepareError("image_unreadable");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, w, h);
    const blob = await canvasToJpeg(canvas, JPEG_QUALITY);
    if (blob.size > MAX_FILE_BYTES) throw new PrepareError("file_too_large");
    return { blob, contentType: "image/jpeg" };
  } finally {
    bmp.close();
    releaseCanvas(canvas);
  }
}

export async function canvasToJpeg(canvas: HTMLCanvasElement, quality = JPEG_QUALITY): Promise<Blob> {
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", quality));
  if (!blob) throw new PrepareError("image_unreadable");
  return blob;
}

/** Free a canvas' backing store right away (mobile Safari keeps it until GC otherwise). */
export function releaseCanvas(c: HTMLCanvasElement | null | undefined) {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

/**
 * Approximation of the server's greyscale processing (6.11 steps 2-3) for the preview ONLY: luma, then stretch
 * the 1%/99% percentiles. Operates in place on RGBA pixels. Pure, unit-tested.
 */
export function grayPreviewPixels(rgba: Uint8ClampedArray, lowerPct = 1, upperPct = 99): void {
  const n = rgba.length / 4;
  const hist = new Array<number>(256).fill(0);
  const luma = new Uint8Array(n);
  for (let i = 0, j = 0; j < n; i += 4, j++) {
    const v = Math.round(rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114);
    luma[j] = v;
    hist[v]++;
  }
  const pick = (pct: number) => {
    const target = (n * pct) / 100;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  const lo = pick(lowerPct);
  const hi = Math.max(lo + 1, pick(upperPct));
  const scale = 255 / (hi - lo);
  for (let i = 0, j = 0; j < n; i += 4, j++) {
    const v = Math.max(0, Math.min(255, Math.round((luma[j] - lo) * scale)));
    rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
  }
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
