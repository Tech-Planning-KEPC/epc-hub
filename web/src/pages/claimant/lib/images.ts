// Client-side image preparation (design.md 8.1): long side 2000px, JPEG quality 0.8. PDFs are uploaded as-is.
// HEIC is converted when the browser can decode it; otherwise the user is asked to switch the camera setting.
export const MAX_SIDE = 2000;
export const JPEG_QUALITY = 0.8;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export class PrepareError extends Error {
  constructor(public reason: "heic_unsupported" | "image_unreadable" | "file_type_not_allowed" | "file_too_large") {
    super(reason);
  }
}

const isHeic = (f: File) => /image\/hei[cf]/i.test(f.type) || /\.(heic|heif)$/i.test(f.name);

export async function prepareFile(file: File): Promise<{ blob: Blob; contentType: "image/jpeg" | "application/pdf" }> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    if (file.size > MAX_FILE_BYTES) throw new PrepareError("file_too_large");
    return { blob: file, contentType: "application/pdf" };
  }
  if (!file.type.startsWith("image/") && !isHeic(file)) throw new PrepareError("file_type_not_allowed");
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new PrepareError(isHeic(file) ? "heic_unsupported" : "image_unreadable");
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new PrepareError("image_unreadable");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", JPEG_QUALITY));
  if (!blob) throw new PrepareError("image_unreadable");
  if (blob.size > MAX_FILE_BYTES) throw new PrepareError("file_too_large");
  return { blob, contentType: "image/jpeg" };
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
