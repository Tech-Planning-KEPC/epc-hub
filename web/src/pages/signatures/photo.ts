import { binarizeSignaturePhoto } from "@shared/signatureRaster";
import { decodeUprightBitmap, makePhotoCanvas } from "../../lib/photoCanvas";
import { fullQuad, isConvexQuad, polygonArea, type Quad } from "../claimant/lib/scanGeometry";
import { warpCanvas } from "../claimant/lib/scanImage";

export const MAX_ORIGINAL_BYTES = 15 * 1024 * 1024;
const MAX_PHOTO_BYTES = 1.5 * 1024 * 1024;
const MAX_EDGE = 1600;
export function initialSignatureCorners(photo: HTMLCanvasElement): Quad {
  const { width, height } = photo;
  return fullQuad(width, height).map(({ x, y }) => ({
    x: width * 0.06 + x * 0.88,
    y: height * 0.06 + y * 0.88,
  })) as Quad;
}

export function canCropSignature(photo: HTMLCanvasElement, corners: Quad): boolean {
  return isConvexQuad(corners) && polygonArea(corners) >= photo.width * photo.height * 0.0025;
}

export function imageKind(bytes: Uint8Array): "jpeg" | "png" | "webp" | "heic" | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, size: number) => String.fromCharCode(...bytes.subarray(offset, offset + size));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    // Multi-Picture Format files use an APP2 MPF segment before the image scan.
    for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
      while (i + 1 < bytes.length && bytes[i + 1] === 0xff) i++;
      const marker = bytes[i + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (i + 4 > bytes.length) return null;
      const segment = view.getUint16(i + 2);
      if (segment < 2 || i + 2 + segment > bytes.length) return null;
      if (marker === 0xe2 && segment >= 6 && ascii(i + 4, 4) === "MPF\0") return null;
      i += segment + 2;
    }
    return "jpeg";
  }
  if (bytes[0] === 137 && ascii(1, 7) === "PNG\r\n\x1a\n") {
    for (let i = 8; i + 12 <= bytes.length;) {
      if (ascii(i + 4, 4) === "acTL") return null;
      if (ascii(i + 4, 4) === "IEND") return "png";
      i += view.getUint32(i) + 12;
    }
    return null;
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    for (let i = 12; i + 8 <= bytes.length;) {
      const tag = ascii(i, 4);
      if (tag === "ANIM" || tag === "ANMF") return null;
      const size = view.getUint32(i + 4, true);
      if (i + 8 + size > bytes.length) return null;
      if (tag === "VP8X" && size > 0 && (bytes[i + 8] & 0x02)) return null;
      i += 8 + size + (size % 2);
    }
    return "webp";
  }
  if (bytes.length >= 16 && ascii(4, 4) === "ftyp" && ["heic", "heix", "mif1"].includes(ascii(8, 4))) {
    const end = Math.min(bytes.length, view.getUint32(0));
    for (let i = 16; i + 4 <= Math.min(end, 256); i += 4) {
      if (["msf1", "hevc", "hevx", "avif", "avis"].includes(ascii(i, 4))) return null;
    }
    return "heic";
  }
  return null;
}

async function decode(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try { return await decodeUprightBitmap(file); } catch { /* Try native image decoding below. */ }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("image_unreadable"));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function loadSignaturePhoto(file: File) {
  if (file.size > MAX_ORIGINAL_BYTES) throw new Error("image_too_large");
  if (!imageKind(new Uint8Array(await file.arrayBuffer()))) throw new Error("image_not_supported");
  const img = await decode(file);
  try {
    if (img.width < 1 || img.height < 1) throw new Error("image_unreadable");
    const factor = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
    const result = makePhotoCanvas(Math.max(1, Math.round(img.width * factor)), Math.max(1, Math.round(img.height * factor)));
    const ctx = result.getContext("2d")!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, result.width, result.height);
    ctx.drawImage(img, 0, 0, result.width, result.height);
    const pixels = ctx.getImageData(0, 0, result.width, result.height);
    binarizeSignaturePhoto(pixels);
    ctx.putImageData(pixels, 0, 0);
    return result;
  } finally {
    if ("close" in img) img.close();
  }
}

/** The saved-signature PNG path does not invoke the photo extraction service. */
export async function loadSignaturePng(file: File): Promise<string> {
  if (file.size > MAX_PHOTO_BYTES) throw new Error("signature_png_size");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (imageKind(bytes) !== "png") throw new Error("signature_png_format");
  const image = await decode(file);
  try {
    if (!image.width || !image.height || Math.max(image.width, image.height) > MAX_EDGE) {
      throw new Error("signature_png_size");
    }
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("image_unreadable"));
      reader.readAsDataURL(new Blob([bytes], { type: "image/png" }));
    });
  } finally {
    if ("close" in image) image.close();
  }
}

export function rotatePhoto(source: HTMLCanvasElement) {
  const result = makePhotoCanvas(source.height, source.width);
  const ctx = result.getContext("2d")!;
  ctx.translate(result.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(source, 0, 0);
  return result;
}

/** Render once so the preview and the bytes sent for extraction use the same pixels. */
export function cropSignaturePhoto(source: HTMLCanvasElement, corners: Quad): HTMLCanvasElement {
  if (!canCropSignature(source, corners)) throw new Error("signature_crop_invalid");
  const cropped = warpCanvas(source, corners, { short: MAX_EDGE, long: MAX_EDGE });
  try {
    const context = cropped.getContext("2d")!;
    const pixels = context.getImageData(0, 0, cropped.width, cropped.height);
    // Scaling the crop can interpolate neighboring pixels. Keep the final image strictly binary.
    for (let at = 0; at < pixels.data.length; at += 4) {
      const value = pixels.data[at] < 128 ? 0 : 255;
      pixels.data[at] = pixels.data[at + 1] = pixels.data[at + 2] = value;
      pixels.data[at + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    return cropped;
  } catch (error) {
    cropped.width = cropped.height = 0;
    throw error;
  }
}

export async function photoBase64(cropped: HTMLCanvasElement) {
  const blob = await new Promise<Blob | null>((resolve) => cropped.toBlob(resolve, "image/png"));
  if (!blob || blob.type !== "image/png" || blob.size > MAX_PHOTO_BYTES) throw new Error("image_too_large");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("image_unreadable"));
    reader.readAsDataURL(blob);
  });
}
