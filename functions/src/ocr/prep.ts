// Image preparation for the model (design.md 6.9.3 step 5, 6.9.4 용량). Downloads ONLY the pinned generation,
// refuses anything that is not a photo (PDFs are never read, 6.9.2), sends a fully checked metadata-free JPEG as is
// or applies the light preparation (re-encode without metadata), then fits the model input: each image <= 1.5MB,
// total <= 4MB. The greyscale archive copy (6.11) is a different step, made at submit time.
// Decoding is one image at a time (sharp concurrency 1) and at most 2 requests decode per instance.
import sharp from "sharp";
import { bucket } from "../lib/firebase";
import { LIMITS } from "../shared/constants";
import { SHARP_OPTS } from "../duplicates/imgproc";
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

/** Model input cap for the light preparation (MEDIUM media resolution does not need more). */
export const OCR_PREP = { maxShort: 1536, maxLong: 3072, quality: 85 } as const;

/** Load libvips on a warm-up so the first real photo does not pay for it. */
export async function preloadImageLib(): Promise<void> {
  configureSharp();
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
}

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
  return sharp(jpeg, SHARP_OPTS).resize(w, h, { fit: "fill" }).jpeg({ quality: 70, mozjpeg: true }).toBuffer();
}

export type JpegCheck =
  | { ok: true; width: number; height: number; scans: number }
  | { ok: false; reason: string };

/** Most scans a pass-through JPEG may have (progressive JPEGs from browsers use about 10). */
export const JPEG_MAX_SCANS = 32;

/** SOF markers we accept: baseline, extended sequential, progressive (Huffman). No lossless/hierarchical/arithmetic. */
const SOF_OK = new Set([0xc0, 0xc1, 0xc2]);
/** Table/control segments allowed anywhere between SOI and EOI. */
const TABLES_OK = new Set([0xdb /* DQT */, 0xc4 /* DHT */, 0xdd /* DRI */]);

/**
 * APP0 that carries nothing but a JFIF header without thumbnail: "JFIF\0", version, density units/values,
 * thumbnail 0x0 (exactly 16 bytes of segment). Browsers' canvas encoders write this; it holds no photo metadata.
 */
function isBareJfif(b: Buffer, start: number, len: number): boolean {
  if (len !== 16) return false;
  const p = start + 4;
  return b.toString("latin1", p, p + 5) === "JFIF\0" && b[p + 12] === 0 && b[p + 13] === 0;
}

/**
 * Full structural parse of a JPEG, SOI to EOI (design 6.9.3 step 5, 22nd review I2). Accepts only: SOI first;
 * an optional bare JFIF APP0; DQT/DHT/DRI; exactly one SOF0/1/2 (8-bit, 1 or 3 components, nonzero size) before
 * the first SOS; one or more SOS each followed by entropy-coded data (stuffed 0xFF00 and RST0-7 only); EOI as the
 * very last two bytes. Anything else (APP1-15 such as EXIF/XMP/ICC, any non-JFIF APP0, COM, DNL, fill bytes,
 * unknown markers, truncation, data after EOI, too many scans) is "not clean" and the caller re-encodes.
 */
export function checkJpegStructure(b: Buffer): JpegCheck {
  const bad = (reason: string): JpegCheck => ({ ok: false, reason });
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return bad("no_soi");
  let i = 2;
  let width = 0;
  let height = 0;
  let sof = false;
  let scans = 0;
  let sawJfif = false;
  for (;;) {
    if (i + 2 > b.length) return bad("truncated");
    if (b[i] !== 0xff) return bad("expected_marker");
    const m = b[i + 1];
    if (m === 0xd9) {
      if (!sof || scans === 0) return bad("no_image");
      if (i + 2 !== b.length) return bad("trailing_data");
      return { ok: true, width, height, scans };
    }
    if (m === 0xff || m === 0x00 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) return bad("unexpected_marker");
    if (i + 4 > b.length) return bad("truncated");
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) return bad("bad_length");
    const body = i + 4;
    if (m === 0xe0) {
      if (sawJfif || sof || scans || !isBareJfif(b, i, len)) return bad("app_segment");
      sawJfif = true;
    } else if (SOF_OK.has(m)) {
      if (sof || len < 8) return bad("bad_sof");
      const precision = b[body];
      height = b.readUInt16BE(body + 1);
      width = b.readUInt16BE(body + 3);
      const comps = b[body + 5];
      if (precision !== 8 || !width || !height || (comps !== 1 && comps !== 3) || len !== 8 + 3 * comps) return bad("bad_sof");
      sof = true;
    } else if (TABLES_OK.has(m)) {
      // tables: content is not interpreted here; the decoder validates it (sharp below)
    } else if (m === 0xda) {
      if (!sof) return bad("sos_before_sof");
      if (++scans > JPEG_MAX_SCANS) return bad("too_many_scans");
      const ns = b[body];
      if (ns < 1 || ns > 4 || len !== 6 + 2 * ns) return bad("bad_sos");
      // entropy-coded data up to the next real marker
      let j = i + 2 + len;
      for (;;) {
        if (j + 1 >= b.length) return bad("truncated");
        if (b[j] !== 0xff) {
          j++;
          continue;
        }
        const n = b[j + 1];
        if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) {
          j += 2;
          continue;
        }
        break;
      }
      i = j;
      continue;
    } else {
      // APP1-15 (EXIF, XMP, ICC, ...), COM, DNL, DAC, other SOFn, JPG/JPGn, reserved: not allowed
      return bad(m === 0xfe ? "comment" : m >= 0xe1 && m <= 0xef ? "app_segment" : "unexpected_marker");
    }
    i += 2 + len;
  }
}

/** True unless the full structural parse confirms a metadata-free JPEG (kept for callers/tests). */
export function jpegHasMetadata(b: Buffer): boolean {
  return !checkJpegStructure(b).ok;
}

/**
 * 1.14 speed-up, tightened by 22nd review I2: the original bytes go to the model ONLY when the whole file parses as
 * a standard JPEG with no metadata and nothing after EOI (checkJpegStructure), it is <= 1.5MB, its size is within
 * both the decode limits (10.3) and the light-preparation caps (OCR_PREP), and the decoder agrees on the size and
 * sees no EXIF/ICC/XMP/IPTC. Anything else, including anything we cannot judge, takes the light preparation below
 * (re-encoded without metadata). The archived copy is always made by the submit pipeline (6.11), not here.
 */
export async function passThrough(original: Buffer): Promise<boolean> {
  if (original.length === 0 || original.length > OCR_LIMITS.maxImageBytes) return false;
  if (sniffType(original) !== "image/jpeg") return false;
  const c = checkJpegStructure(original);
  if (!c.ok) return false;
  const { width: w, height: h } = c;
  if (w > LIMITS.imageMaxSide || h > LIMITS.imageMaxSide || w * h > LIMITS.imageMaxPixels) return false;
  if (Math.min(w, h) > OCR_PREP.maxShort || Math.max(w, h) > OCR_PREP.maxLong) return false;
  try {
    const meta = await sharp(original, SHARP_OPTS).metadata();
    if (meta.format !== "jpeg" || meta.width !== w || meta.height !== h) return false;
    if (meta.exif || meta.icc || meta.xmp || meta.iptc || (meta.orientation && meta.orientation !== 1)) return false;
    return true;
  } catch {
    return false;
  }
}

/** One photo: sniff, decode limits, light preparation (orientation, size cap, JPEG without metadata), then fit <= 1.5MB. */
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
    // Light preparation for the model (1.14): orientation, size cap, plain JPEG without metadata. The greyscale
    // archive processing (6.11) is for the stored copy only and was far too slow here.
    out = await sharp(original, SHARP_OPTS)
      .timeout({ seconds: 10 })
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({ width: OCR_PREP.maxShort, height: OCR_PREP.maxLong, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: OCR_PREP.quality })
      .toBuffer();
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

