// Image fingerprints and thumbnails (design 6.8 참고 후보 – 이미지 유사, 6.11 지문 버전 이관).
// dHash: grey 9x8, compare horizontally adjacent pixels -> 64 bits. Two algorithm versions run in parallel:
//   dh1  input = the old archive image (browser 2000px q0.8 -> server rotate q85). New uploads reproduce that
//        path on the server (source "upload"); legacy files use their stored re-saved copy (source "resaved").
//   dh2  input = 6.11 steps 2-4 (greyscale, contrast, resize) of the upload (source "upload"); legacy files
//        apply steps 2-5 to the stored copy (source "resaved").
// Fingerprints of different versions are never compared with each other.
import sharp from "sharp";
import { PDFDocument, PDFName, PDFDict, PDFRawStream, PDFNumber, PDFArray } from "pdf-lib";
import { LIMITS } from "../shared/constants";
import { SHARP_OPTS, dh1InputFromUpload, dh2InputFromResaved, dh2InputFromUpload, rawInput, type Raw } from "./imgproc";

export type FpVersion = "dh1" | "dh2";
export const FP_VERSIONS: readonly FpVersion[] = ["dh1", "dh2"];
export type FpSource = "upload" | "resaved";

/** Thumbnails: long side 400 from the stored image (6.11 썸네일). */
export const THUMB_MAX = 400;

export interface PageResult {
  page: number; // 1-based
  /** Per version: 16 hex chars, or null when the page could not be fingerprinted. */
  fingerprints: Record<FpVersion, string | null>;
  thumbnail: Buffer | null;
}

function bitsOf(data: Buffer): string {
  let hex = "";
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (data[y * 9 + x] > data[y * 9 + x + 1] ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** dHash of an encoded image (dh1 algorithm, unchanged). */
export async function dHash(img: Buffer): Promise<string> {
  const data = await sharp(img, SHARP_OPTS)
    .timeout({ seconds: 20 })
    .rotate()
    .flatten({ background: "#ffffff" })
    .greyscale()
    .normalise()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer();
  return bitsOf(data);
}

/** dHash of raw pixels (dh2: input already rotated/greyscale). */
export async function dHashRaw(r: Raw): Promise<string> {
  const data = await rawInput(r).timeout({ seconds: 20 }).greyscale().normalise().resize(9, 8, { fit: "fill" }).raw().toBuffer();
  return bitsOf(data);
}

const orNull = async (p: Promise<string>) => p.catch(() => null);

/** Both fingerprints of a NEW upload (computed at submit, where the upload bytes are available). */
export async function uploadFingerprints(upload: Buffer, dh2Input?: Raw): Promise<Record<FpVersion, string | null>> {
  const [dh1, dh2] = await Promise.all([
    orNull(dh1InputFromUpload(upload).then(dHash)),
    orNull((dh2Input ? Promise.resolve(dh2Input) : dh2InputFromUpload(upload)).then(dHashRaw)),
  ]);
  return { dh1, dh2 };
}

/** Fingerprint of one image for a version, from the given source. */
export async function imageFingerprint(img: Buffer, version: FpVersion, source: FpSource): Promise<string | null> {
  if (version === "dh1") return orNull(source === "upload" ? dh1InputFromUpload(img).then(dHash) : dHash(img));
  return orNull((source === "upload" ? dh2InputFromUpload(img) : dh2InputFromResaved(img)).then(dHashRaw));
}

export async function thumbnail(img: Buffer): Promise<Buffer> {
  return sharp(img, SHARP_OPTS)
    .timeout({ seconds: 20 })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize({ width: THUMB_MAX, height: THUMB_MAX, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
}

/** What to compute for each version of a page: an image + its source, or a known value. */
export type VersionPlan = Partial<Record<FpVersion, { source: FpSource } | { value: string | null }>>;

async function imagePage(page: number, img: Buffer, plan: VersionPlan, withThumb: boolean): Promise<PageResult> {
  const fingerprints: Record<FpVersion, string | null> = { dh1: null, dh2: null };
  await Promise.all(
    FP_VERSIONS.map(async (v) => {
      const p = plan[v];
      if (!p) return;
      fingerprints[v] = "value" in p ? p.value : await imageFingerprint(img, v, p.source);
    }),
  );
  const thumb = withThumb ? await thumbnail(img).catch(() => null) : null;
  return { page, fingerprints, thumbnail: thumb };
}

/**
 * PDF pages cannot be rendered here (no rasterizer in Functions). For each page we take the largest embedded
 * JPEG (DCTDecode) image — the usual case for scanned/phone-made PDFs. Pages without one are not fingerprinted
 * (the scan is then "partial"). PDFs are stored as uploaded, so their source is always "upload".
 */
async function pdfPages(buf: Buffer, versions: readonly FpVersion[]): Promise<PageResult[]> {
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  const out: PageResult[] = [];
  const pages = doc.getPages().slice(0, LIMITS.pdfMaxPages);
  const plan: VersionPlan = {};
  // Computation path only (the recorded source of a PDF is "upload": stored bytes = upload bytes):
  // dh1 of a PDF page has always been the plain dHash of the embedded JPEG ("resaved" path = no re-processing);
  // dh2 applies steps 2-4 to it.
  if (versions.includes("dh1")) plan.dh1 = { source: "resaved" };
  if (versions.includes("dh2")) plan.dh2 = { source: "upload" };
  for (let i = 0; i < pages.length; i++) {
    let best: Buffer | null = null;
    let bestArea = 0;
    const xo = pages[i].node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
    if (xo) {
      for (const [, ref] of xo.entries()) {
        const obj = doc.context.lookup(ref);
        if (!(obj instanceof PDFRawStream)) continue;
        const d = obj.dict;
        if (d.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
        const filter = d.get(PDFName.of("Filter"));
        const isJpeg =
          filter === PDFName.of("DCTDecode") ||
          (filter instanceof PDFArray && filter.size() === 1 && filter.get(0) === PDFName.of("DCTDecode"));
        if (!isJpeg) continue;
        const w = (d.lookup(PDFName.of("Width")) as PDFNumber | undefined)?.asNumber() ?? 0;
        const h = (d.lookup(PDFName.of("Height")) as PDFNumber | undefined)?.asNumber() ?? 0;
        if (w * h > bestArea) {
          bestArea = w * h;
          best = Buffer.from(obj.contents);
        }
      }
    }
    out.push(best ? await imagePage(i + 1, best, plan, true) : { page: i + 1, fingerprints: { dh1: null, dh2: null }, thumbnail: null });
  }
  return out;
}

/**
 * Fingerprint every page of a stored file (photos have one page) for the requested versions.
 * `photoPlan` says, for a photo, where each version comes from (precomputed upload value or the stored copy).
 */
export async function fingerprintFile(
  buf: Buffer,
  contentType: string,
  opts: { versions?: readonly FpVersion[]; photoPlan?: VersionPlan } = {},
): Promise<PageResult[]> {
  const versions = opts.versions ?? FP_VERSIONS;
  if (contentType === "application/pdf") return pdfPages(buf, versions);
  const plan: VersionPlan = {};
  for (const v of versions) plan[v] = opts.photoPlan?.[v] ?? { source: "resaved" };
  return [await imagePage(1, buf, plan, true)];
}
