// Image preparation for the model (design.md 6.9.3 step 5, 6.9.4 용량). Downloads ONLY the pinned generation,
// refuses anything that is not a photo (PDFs are never read, 6.9.2), applies the 6.11 greyscale steps (the same
// code as the archive copy: duplicates/imgproc.ts), then fits the model input: each image <= 1.5MB, total <= 4MB.
// Decoding is one image at a time (sharp concurrency 1) and at most 2 requests decode per instance.
import sharp from "sharp";
import { bucket } from "../lib/firebase";
import { LIMITS } from "../shared/constants";
import { SHARP_OPTS, processPhoto } from "../duplicates/imgproc";
import { sniffType } from "../claimant/files";
import { OCR_LIMITS } from "./constants";
import type { PinnedSlot } from "./model";

export class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      this.waiting.shift()?.();
    };
  }
  get inUse() {
    return this.active;
  }
}

/** Per-instance decode gate (6.9.4: 2 decoding requests per instance, the rest wait). */
export const decodeGate = new Semaphore(OCR_LIMITS.decodeConcurrency);

export class PrepError extends Error {
  constructor(public readonly code: "upload_missing" | "not_image" | "image_unreadable" | "too_large" | "timeout") {
    super(code);
  }
}

let sharpConfigured = false;
function configureSharp() {
  if (sharpConfigured) return;
  // Set lazily: only instances that actually prepare OCR images get the single-thread setting.
  sharp.concurrency(1);
  sharpConfigured = true;
}

async function downloadPinned(p: PinnedSlot): Promise<Buffer> {
  let buf: Buffer;
  try {
    [buf] = await bucket().file(p.path, { generation: p.generation as any }).download();
    // Belt and braces (and the emulator, which ignores `generation` on reads): the live object must still be the
    // pinned generation. Uploads are create-only, so a different one means the slot changed under us.
    const [meta] = await bucket().file(p.path).getMetadata();
    if (String(meta.generation) !== p.generation) throw new Error("generation");
  } catch {
    // Another generation is never used instead (6.9.3 step 5).
    throw new PrepError("upload_missing");
  }
  return buf;
}

async function shrink(jpeg: Buffer, factor: number): Promise<Buffer> {
  const m = await sharp(jpeg, SHARP_OPTS).metadata();
  const w = Math.max(1, Math.round((m.width ?? 1) * factor));
  const h = Math.max(1, Math.round((m.height ?? 1) * factor));
  return sharp(jpeg, SHARP_OPTS).resize(w, h, { fit: "fill" }).toColourspace("b-w").jpeg({ quality: 70, mozjpeg: true }).toBuffer();
}

/** JPEG segments that can carry metadata (EXIF/GPS in APP1, other APPn, comments). The screen's canvas output has none. */
export function jpegHasMetadata(b: Buffer): boolean {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return true;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xda) return false; // start of scan: no more header segments
    if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) return true; // APP1-APP15, COM (APP0/JFIF is fine)
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return true;
    i += 2 + len;
  }
  return true; // malformed header: process it
}

/**
 * 1.14 speed-up: the screen already cropped and shrank the photo and re-encoded it without metadata. Such a JPEG
 * (<= 1.5MB, within the decode limits, no metadata segments) goes to the model as is; anything else takes the full
 * 6.11 processing below. The archived copy is always made by the submit pipeline (6.11), not here.
 */
export async function passThrough(original: Buffer): Promise<boolean> {
  if (original.length === 0 || original.length > OCR_LIMITS.maxImageBytes) return false;
  if (sniffType(original) !== "image/jpeg" || jpegHasMetadata(original)) return false;
  try {
    const meta = await sharp(original, SHARP_OPTS).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    return !!w && !!h && w <= LIMITS.imageMaxSide && h <= LIMITS.imageMaxSide && w * h <= LIMITS.imageMaxPixels;
  } catch {
    return false;
  }
}

/** One photo: sniff, decode limits, 6.11 greyscale processing (steps 1-6), then fit <= 1.5MB. */
export async function prepareOne(original: Buffer): Promise<Buffer> {
  if (await passThrough(original)) return original;
  if (original.length === 0 || original.length > LIMITS.bytesPerFile) throw new PrepError("too_large");
  const type = sniffType(original);
  if (type !== "image/jpeg" && type !== "image/png" && type !== "image/webp") throw new PrepError("not_image");
  let out: Buffer;
  try {
    const meta = await sharp(original, SHARP_OPTS).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) throw new PrepError("image_unreadable");
    if (w > LIMITS.imageMaxSide || h > LIMITS.imageMaxSide || w * h > LIMITS.imageMaxPixels) throw new PrepError("too_large");
    out = (await processPhoto(original, false)).bytes;
  } catch (e) {
    if (e instanceof PrepError) throw e;
    throw new PrepError("image_unreadable");
  }
  for (let i = 0; i < 4 && out.length > OCR_LIMITS.maxImageBytes; i++) out = await shrink(out, 0.75);
  if (out.length > OCR_LIMITS.maxImageBytes) throw new PrepError("too_large");
  return out;
}

/** All photos of a run, in pin order. Total must end <= 4MB (shrinks the largest first). */
export async function prepareImages(pins: PinnedSlot[], deadlineMs: number): Promise<Buffer[]> {
  configureSharp();
  const release = await decodeGate.acquire();
  try {
    const out: Buffer[] = [];
    for (const p of pins) {
      if (Date.now() >= deadlineMs) throw new PrepError("timeout");
      out.push(await prepareOne(await downloadPinned(p)));
    }
    const total = () => out.reduce((s, b) => s + b.length, 0);
    for (let i = 0; i < 6 && total() > OCR_LIMITS.maxTotalImageBytes; i++) {
      const k = out.reduce((best, b, j) => (b.length > out[best].length ? j : best), 0);
      out[k] = await shrink(out[k], 0.75);
    }
    if (total() > OCR_LIMITS.maxTotalImageBytes) throw new PrepError("too_large");
    if (Date.now() >= deadlineMs) throw new PrepError("timeout");
    return out;
  } finally {
    release();
  }
}

