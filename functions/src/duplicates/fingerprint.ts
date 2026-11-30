// Image fingerprints and thumbnails (design 6.8 참고 후보 – 이미지 유사). dHash: grey 9x8, compare
// horizontally adjacent pixels -> 64 bits. Orientation normalized via EXIF rotate, size via resize.
import sharp from "sharp";
import { PDFDocument, PDFName, PDFDict, PDFRawStream, PDFNumber, PDFArray } from "pdf-lib";
import { LIMITS } from "../shared/constants";

const SHARP_OPTS = { limitInputPixels: LIMITS.imageMaxPixels, failOn: "error" as const };
const THUMB_MAX = 640;

export interface PageResult {
  page: number; // 1-based
  fingerprint: string | null; // 16 hex chars, or null when the page could not be fingerprinted
  thumbnail: Buffer | null;
}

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
  let hex = "";
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (data[y * 9 + x] > data[y * 9 + x + 1] ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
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

async function imagePage(page: number, img: Buffer): Promise<PageResult> {
  try {
    const [fingerprint, thumb] = await Promise.all([dHash(img), thumbnail(img)]);
    return { page, fingerprint, thumbnail: thumb };
  } catch {
    return { page, fingerprint: null, thumbnail: null };
  }
}

/**
 * PDF pages cannot be rendered here (no rasterizer in Functions). For each page we take the largest embedded
 * JPEG (DCTDecode) image — the usual case for scanned/phone-made PDFs. Pages without one are not fingerprinted
 * (the scan is then "partial").
 */
async function pdfPages(buf: Buffer): Promise<PageResult[]> {
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  const out: PageResult[] = [];
  const pages = doc.getPages().slice(0, LIMITS.pdfMaxPages);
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
    out.push(best ? await imagePage(i + 1, best) : { page: i + 1, fingerprint: null, thumbnail: null });
  }
  return out;
}

/** Fingerprint every page (photos have one page). */
export async function fingerprintFile(buf: Buffer, contentType: string): Promise<PageResult[]> {
  if (contentType === "application/pdf") return pdfPages(buf);
  return [await imagePage(1, buf)];
}
