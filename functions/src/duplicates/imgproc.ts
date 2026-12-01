// Receipt photo processing (design.md 6.11) shared by the archive step (claimant/files.ts) and the image
// fingerprints (6.8, 6.11 지문 버전 이관). Pure sharp code, no I/O, so it is unit-testable.
//
// Steps (6.11 처리 단계):
//   1. decode (limits as 10.3), EXIF rotate, metadata dropped (sharp default on output)
//   2. greyscale 8-bit (no thresholding)
//   3. contrast: stretch the 1%/99% luminance percentiles + mild local contrast (CLAHE)
//   4. resize: short side <= 1100, long side <= 4000, never upscale
//   5. mild unsharp mask after the resize
//   6. greyscale JPEG q70 progressive (mozjpeg); [컬러로 보관] skips 2-3 and stores colour JPEG q80
// Every step is a separate sharp pipeline over raw pixels: sharp reorders operations inside one pipeline
// (e.g. resize before normalise), and the design fixes the order. Raw intermediates avoid extra JPEG loss.
import sharp, { type Sharp } from "sharp";
import { LIMITS } from "../shared/constants";

export const IMGPROC_VERSION = "imgproc-v1";
export type ImgprocMode = "gray" | "color";

/** Starting values (Q39: tuned with pilot samples). */
export const IMGPROC = {
  shortSideMax: 1100,
  longSideMax: 4000,
  lowerPercentile: 1,
  upperPercentile: 99,
  /** CLAHE: tiles of ~1/8 of the short side, low slope = mild local contrast (shadow reduction). */
  claheTilesPerShortSide: 8,
  claheMinTile: 16,
  claheMaxSlope: 2,
  sharpenSigma: 0.9,
  grayQuality: 70,
  colorQuality: 80,
  timeoutSeconds: 20,
} as const;

/** The old browser step reproduced for dh1 (6.11 지문 버전 이관: 긴 변 2000px·품질 0.8 → 방향 적용·품질 85). */
export const DH1_LEGACY = { longSide: 2000, browserQuality: 80, serverQuality: 85 } as const;

export const SHARP_OPTS = { limitInputPixels: LIMITS.imageMaxPixels, failOn: "error" as const };

export interface Raw {
  data: Buffer;
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
}

const fromRaw = (r: Raw) => sharp(r.data, { raw: { width: r.width, height: r.height, channels: r.channels } });

async function toRaw(s: Sharp): Promise<Raw> {
  const { data, info } = await s.timeout({ seconds: IMGPROC.timeoutSeconds }).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels as Raw["channels"] };
}

/**
 * Target size for step 4: short side <= 1100 and long side <= 4000, keeping the aspect ratio. Returns null
 * when the image already fits (never upscale).
 */
export function capSize(width: number, height: number, short: number = IMGPROC.shortSideMax, long: number = IMGPROC.longSideMax) {
  const s = Math.min(width, height);
  const l = Math.max(width, height);
  const scale = Math.min(1, short / s, long / l);
  if (scale >= 1) return null;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Working-size bound for the raw intermediates: 2x the archive caps. Normal uploads (client caps 1600/4800) are
 * below it and keep full resolution through steps 2-3; only oversized uploads are pre-shrunk, so memory per
 * file stays bounded (submit processes 3 files at a time in 1 GiB).
 */
export const WORK_CAP = { short: IMGPROC.shortSideMax * 2, long: IMGPROC.longSideMax * 2 } as const;

/** Step 1: decode + EXIF rotate (colour kept, alpha flattened on white), bounded to WORK_CAP. */
export async function decodeRotated(input: Buffer): Promise<Raw> {
  const meta = await sharp(input, SHARP_OPTS).metadata();
  const swap = (meta.orientation ?? 1) >= 5;
  const w = (swap ? meta.height : meta.width) ?? 0;
  const h = (swap ? meta.width : meta.height) ?? 0;
  let s = sharp(input, SHARP_OPTS).rotate().flatten({ background: "#ffffff" });
  const t = w && h ? capSize(w, h, WORK_CAP.short, WORK_CAP.long) : null;
  if (t) s = s.resize(t.width, t.height, { fit: "fill", kernel: "lanczos3" });
  return toRaw(s.toColourspace("srgb"));
}

/** Steps 2-3 on rotated pixels: greyscale 8-bit, percentile stretch, mild CLAHE. */
export async function grayContrast(rotated: Raw): Promise<Raw> {
  const grey = await toRaw(fromRaw(rotated).greyscale().toColourspace("b-w"));
  const stretched = await toRaw(
    fromRaw(grey).normalise({ lower: IMGPROC.lowerPercentile, upper: IMGPROC.upperPercentile }).toColourspace("b-w"),
  );
  const tile = Math.max(IMGPROC.claheMinTile, Math.round(Math.min(stretched.width, stretched.height) / IMGPROC.claheTilesPerShortSide));
  // CLAHE needs tiles smaller than the image; tiny images skip it.
  if (tile >= stretched.width || tile >= stretched.height) return stretched;
  return toRaw(fromRaw(stretched).clahe({ width: tile, height: tile, maxSlope: IMGPROC.claheMaxSlope }).toColourspace("b-w"));
}

/** Step 4: cap the size (no upscale). */
export async function capRaw(r: Raw): Promise<Raw> {
  const t = capSize(r.width, r.height);
  if (!t) return r;
  return toRaw(fromRaw(r).resize(t.width, t.height, { fit: "fill", kernel: "lanczos3" }));
}

/** Step 5: mild unsharp mask. */
export async function sharpenRaw(r: Raw): Promise<Raw> {
  return toRaw(fromRaw(r).sharpen({ sigma: IMGPROC.sharpenSigma }));
}

/** Step 6: encode. Greyscale JPEG has a single channel; no metadata is written. */
export async function encode(r: Raw, mode: ImgprocMode): Promise<Buffer> {
  const s = fromRaw(r).timeout({ seconds: IMGPROC.timeoutSeconds });
  if (mode === "gray") {
    return s.toColourspace("b-w").jpeg({ quality: IMGPROC.grayQuality, progressive: true, mozjpeg: true }).toBuffer();
  }
  return s.toColourspace("srgb").jpeg({ quality: IMGPROC.colorQuality, progressive: true, mozjpeg: true }).toBuffer();
}

export interface ProcessedPhoto {
  bytes: Buffer;
  mode: ImgprocMode;
  width: number;
  height: number;
  /** Steps 2-4 output (greyscale, contrast, resized, NOT sharpened) = the dh2 fingerprint input (6.11). */
  dh2Input: Raw;
}

/**
 * Full archive processing of an uploaded photo (steps 1-6). colorKeep=true ([컬러로 보관]) skips 2-3 and stores
 * colour q80. dh2Input is always the greyscale steps 2-4 image of the upload, whatever the stored mode.
 */
export async function processPhoto(upload: Buffer, colorKeep: boolean): Promise<ProcessedPhoto> {
  const rotated = await decodeRotated(upload);
  // Resize first, then greyscale + contrast on the capped image: CLAHE on the full upload dominated the time
  // (seconds per photo on one vCPU). Same output caps and steps; only the order of 3 and 4 changes.
  const grayResized = await grayContrast(await capRaw(rotated));
  if (!colorKeep) {
    const bytes = await encode(await sharpenRaw(grayResized), "gray");
    return { bytes, mode: "gray", width: grayResized.width, height: grayResized.height, dh2Input: grayResized };
  }
  const colourResized = await capRaw(rotated);
  const bytes = await encode(await sharpenRaw(colourResized), "color");
  return { bytes, mode: "color", width: colourResized.width, height: colourResized.height, dh2Input: grayResized };
}

/** dh2 input of a NEW upload: steps 2-4 (source "upload"). */
export async function dh2InputFromUpload(upload: Buffer): Promise<Raw> {
  return grayContrast(await capRaw(await decodeRotated(upload)));
}

/**
 * dh2 input of an EXISTING stored file (backfill, source "resaved"): the upload bytes are gone, so 6.11 steps
 * 2-5 are applied to the re-saved archive copy.
 */
export async function dh2InputFromResaved(stored: Buffer): Promise<Raw> {
  return sharpenRaw(await grayContrast(await capRaw(await decodeRotated(stored))));
}

/**
 * dh1 input of a NEW upload: reproduce the old path on the server — browser step (long side 2000, JPEG q0.8;
 * browsers apply EXIF orientation when decoding) then the old server step (rotate, JPEG q85).
 */
export async function dh1InputFromUpload(upload: Buffer): Promise<Buffer> {
  const browser = await sharp(upload, SHARP_OPTS)
    .timeout({ seconds: IMGPROC.timeoutSeconds })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize({ width: DH1_LEGACY.longSide, height: DH1_LEGACY.longSide, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: DH1_LEGACY.browserQuality })
    .toBuffer();
  return sharp(browser, SHARP_OPTS).timeout({ seconds: IMGPROC.timeoutSeconds }).rotate().jpeg({ quality: DH1_LEGACY.serverQuality }).toBuffer();
}

export const rawInput = (r: Raw) => fromRaw(r);
