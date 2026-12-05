// 6.12.2 — Normalize images before persistence and strip metadata before any model call.
import { createHash } from "node:crypto";
import { z } from "zod";
import { invalid } from "../lib/errors";

export const SIGNATURE_PROCESSING_VERSION = "signature-image-v2";
export const SIGNATURE_MAX_PNG = 96 * 1024;
export const SIGNATURE_MAX_PHOTO = 1.5 * 1024 * 1024;
const MAX_PHOTO_EDGE = 1600;
const WIDTH = 800;
const HEIGHT = 320;
const PHOTO_INK = 128;
const base64Schema = (max: number) => z.string().min(4).max(Math.ceil(max / 3) * 4);
export const signaturePngSchema = base64Schema(SIGNATURE_MAX_PHOTO);
export const signaturePhotoSchema = base64Schema(SIGNATURE_MAX_PHOTO);
export type SignatureBox = [number, number, number, number];

export function decodeSignatureBase64(value: string, maximum = SIGNATURE_MAX_PHOTO): Buffer {
  if (value.length === 0 || value.length > Math.ceil(maximum / 3) * 4) invalid("signature_image_invalid");
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.length > maximum || bytes.toString("base64") !== value) invalid("signature_image_invalid");
  return bytes;
}

export function validSignatureBox(value: unknown): value is SignatureBox {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((n) => Number.isInteger(n) && n >= 0 && n <= 1000)) return false;
  return value[0] < value[2] && value[1] < value[3];
}

interface Pixels {
  data: Buffer;
  width: number;
  height: number;
}

export interface SignaturePhoto {
  jpeg: Buffer;
  pixels: Pixels;
}

async function readPixels(bytes: Buffer, expected: "png" | "photo"): Promise<Pixels> {
  try {
    const { default: sharp } = await import("sharp");
    const image = sharp(bytes, { limitInputPixels: MAX_PHOTO_EDGE ** 2, failOn: "warning", animated: true });
    const metadata = await image.metadata();
    const format = metadata.format;
    const single = (metadata.pages ?? 1) === 1;
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    if (!single || !width || !height || Math.max(width, height) > MAX_PHOTO_EDGE ||
      (expected === "png" ? format !== "png" : format !== "jpeg" && format !== "png" && format !== "webp")) {
      invalid("signature_image_invalid");
    }
    // PNG metadata alone is insufficient to reject APNG in libvips; reject valid animation control chunks explicitly.
    if (format === "png" && animatedPng(bytes)) invalid("signature_image_invalid");
    const { data, info } = await image.rotate().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.channels !== 4 || !info.width || !info.height || Math.max(info.width, info.height) > MAX_PHOTO_EDGE) invalid("signature_image_invalid");
    return { data, width: info.width, height: info.height };
  } catch {
    invalid("signature_image_invalid");
  }
}

function animatedPng(bytes: Buffer): boolean {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) break;
    const tag = bytes.toString("ascii", offset + 4, offset + 8);
    if (tag === "acTL" || tag === "fcTL" || tag === "fdAT") return true;
    if (tag === "IEND") return false;
    offset += length + 12;
  }
  return false;
}

function luminance(data: Buffer, at: number): number {
  return (data[at] * 299 + data[at + 1] * 587 + data[at + 2] * 114) / 1000;
}

function opacity(data: Buffer, at: number): number {
  const darkness = (255 - luminance(data, at)) * (data[at + 3] / 255);
  return darkness < 45 ? 0 : Math.min(255, Math.round((darkness - 40) * 1.25));
}

interface PixelBox { left: number; top: number; right: number; bottom: number }
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function encodeCrop(pixels: Pixels, crop: PixelBox, maxLuminance = 255): Promise<{ png: Buffer; hash: string }> {
  const w = crop.right - crop.left;
  const h = crop.bottom - crop.top;
  const rgba = Buffer.alloc(w * h * 4);
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = ((crop.top + y) * pixels.width + crop.left + x) * 4;
      const alpha = luminance(pixels.data, at) <= maxLuminance ? opacity(pixels.data, at) : 0;
      rgba[(y * w + x) * 4 + 3] = alpha;
      if (alpha >= 32) count++;
    }
  }
  if (count < 8) invalid("signature_image_blank");
  const { default: sharp } = await import("sharp");
  // Indexed black + alpha cannot reintroduce opaque background, metadata, or original pixels.
  const source = sharp(rgba, { raw: { width: w, height: h, channels: 4 } })
    .resize(WIDTH, HEIGHT, { fit: "inside", withoutEnlargement: true });
  const png = await source.png({ palette: true, colours: 64, dither: 0, compressionLevel: 9 }).toBuffer();
  if (png.length > SIGNATURE_MAX_PNG) invalid("signature_image_too_complex");
  return { png, hash: hash(png) };
}

export async function normalizeDrawnSignature(pngBase64: string) {
  const pixels = await readPixels(decodeSignatureBase64(pngBase64), "png");
  let left = pixels.width, top = pixels.height, right = 0, bottom = 0;
  for (let y = 0; y < pixels.height; y++) {
    for (let x = 0; x < pixels.width; x++) {
      if (opacity(pixels.data, (y * pixels.width + x) * 4) < 32) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
    }
  }
  if (right <= left || bottom <= top) invalid("signature_image_blank");
  return encodeCrop(pixels, {
    left: Math.max(0, left - 2), top: Math.max(0, top - 2),
    right: Math.min(pixels.width, right + 2), bottom: Math.min(pixels.height, bottom + 2),
  });
}

/** Estimate paper brightness in small tiles and interpolate it across the photo. */
function normalizePaper({ data, width, height }: Pixels) {
  const tile = 32;
  const columns = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const paper = new Uint8Array(columns * rows);
  const bins = new Uint16Array(256);

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const xEnd = Math.min((col + 1) * tile, width);
      const yEnd = Math.min((row + 1) * tile, height);
      bins.fill(0);
      let samples = 0;
      for (let y = row * tile; y < yEnd; y += 2) {
        for (let x = col * tile; x < xEnd; x += 2) {
          bins[Math.round(luminance(data, (y * width + x) * 4))]++;
          samples++;
        }
      }
      const rank = Math.ceil(samples * 0.8);
      let count = 0;
      let level = 0;
      for (; level < 255; level++) {
        count += bins[level];
        if (count >= rank) break;
      }
      paper[row * columns + col] = Math.max(110, level);
    }
  }

  const position = (index: number, count: number) => Math.max(0, Math.min(count - 1, index / tile - 0.5));
  const xBlend = Array.from({ length: width }, (_, x) => {
    const pos = position(x, columns);
    const left = Math.floor(pos);
    return { left, right: Math.min(left + 1, columns - 1), fraction: pos - left };
  });
  for (let y = 0; y < height; y++) {
    const pos = position(y, rows);
    const row = Math.floor(pos);
    const top = row * columns;
    const bottom = Math.min(row + 1, rows - 1) * columns;
    const fy = pos - row;
    for (let x = 0; x < width; x++) {
      const { left, right, fraction } = xBlend[x];
      const upper = paper[top + left] + (paper[top + right] - paper[top + left]) * fraction;
      const lower = paper[bottom + left] + (paper[bottom + right] - paper[bottom + left]) * fraction;
      const background = upper + (lower - upper) * fy;
      const at = (y * width + x) * 4;
      const gray = Math.min(255, Math.round(luminance(data, at) * (255 / background)));
      data[at] = data[at + 1] = data[at + 2] = gray;
    }
  }
}

export async function prepareSignaturePhoto(photoBase64: string): Promise<SignaturePhoto> {
  const source = await readPixels(decodeSignatureBase64(photoBase64), "photo");
  const { default: sharp } = await import("sharp");
  // Composite onto white once, retaining the same four-channel pixel geometry for the box check.
  const { data, width, height } = source;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 255) continue;
    const alpha = data[i + 3] / 255;
    for (let ch = 0; ch < 3; ch++) data[i + ch] = Math.round(data[i + ch] * alpha + 255 * (1 - alpha));
    data[i + 3] = 255;
  }
  normalizePaper(source);
  const input = sharp(data, { raw: { width, height, channels: 4 } });
  for (const quality of [88, 72, 58]) {
    const jpeg = await input.clone().jpeg({ quality }).toBuffer();
    if (jpeg.length <= SIGNATURE_MAX_PHOTO) return { jpeg, pixels: source };
  }
  invalid("signature_image_too_complex");
}

export async function extractSignaturePixels({ pixels }: SignaturePhoto, box: SignatureBox) {
  if (!validSignatureBox(box)) invalid("signature_extraction_unsuitable");
  const { width, height, data } = pixels;
  const [yMin, xMin, yMax, xMax] = box;
  if (yMax - yMin < 30 || xMax - xMin < 30 || Math.min(yMin, xMin, 1000 - yMax, 1000 - xMax) <= 20) {
    invalid("signature_extraction_unsuitable");
  }
  const left = Math.floor(xMin * width / 1000);
  const top = Math.floor(yMin * height / 1000);
  const right = Math.ceil(xMax * width / 1000);
  const bottom = Math.ceil(yMax * height / 1000);
  const w = right - left;
  const h = bottom - top;
  let inside = 0, outside = 0;
  const strip = [0, 0, 0, 0];
  const vertical = new Uint16Array(w);
  for (let y = 0; y < height; y++) {
    let horizontal = 0;
    const inRow = y >= top && y < bottom;
    for (let x = 0; x < width; x++) {
      const dark = luminance(data, (y * width + x) * 4) < PHOTO_INK;
      const inCol = x >= left && x < right;
      if (inRow && inCol) {
        horizontal = dark ? horizontal + 1 : 0;
        vertical[x - left] = dark ? vertical[x - left] + 1 : 0;
        if (horizontal >= w * 0.8 || vertical[x - left] >= h * 0.8) invalid("signature_extraction_unsuitable");
        if (dark) inside++;
      } else if (dark) {
        outside++;
        if (inRow && x < left && x >= left - 4) strip[0]++;
        if (inRow && x >= right && x < right + 4) strip[1]++;
        if (inCol && y < top && y >= top - 4) strip[2]++;
        if (inCol && y >= bottom && y < bottom + 4) strip[3]++;
      }
    }
  }
  const density = inside / (w * h);
  if (density < 0.005 || density > 0.35 || outside > inside * 0.2 ||
    strip.some((count, i) => count >= (i < 2 ? h : w) * 0.05)) {
    invalid("signature_extraction_unsuitable");
  }
  return encodeCrop(pixels, { left, top, right, bottom }, 175);
}
