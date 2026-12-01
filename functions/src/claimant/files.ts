// Receipt file checks and copying (design.md 6.5 step 4, 10.3 파일 검증, 6.11 영수증 이미지 처리).
// Each upload is read at a pinned object generation, its real type is sniffed from the bytes, images are decoded
// (size/pixel limits, decode timeout) and processed ONCE into the archive copy (6.11: rotate, greyscale,
// contrast, size caps, mild sharpen, JPEG q70; [컬러로 보관] keeps colour, q80), PDFs are opened and their pages
// counted and stored as uploaded. At the same time the image fingerprints dh1/dh2 are computed from the upload
// bytes (6.11 지문 버전 이관) — the upload is not kept, so this is the only moment they can be. The processing
// version/mode and these fingerprints travel with the stored object's metadata (read by duplicates/scan.ts).
// The result is written to a per-execution path with ifGenerationMatch=0 so a late copy from another run can
// never overwrite a committed file.
import sharp, { type Metadata } from "sharp";
import { PDFDocument } from "pdf-lib";
import { LIMITS } from "../shared/constants";
import { bucket } from "../lib/firebase";
import { precondition } from "../lib/errors";
import { sha256Hex } from "../lib/links";
import { IMGPROC_VERSION, SHARP_OPTS, processPhoto, type ImgprocMode } from "../duplicates/imgproc";
import { uploadFingerprints, type FpVersion } from "../duplicates/fingerprint";
import type { SlotDoc } from "./types";

const IMAGE_TIMEOUT_SECONDS = 20;
const PDF_TIMEOUT_MS = 15_000;

export type SniffedType = "image/jpeg" | "image/png" | "image/webp" | "image/heic" | "application/pdf";

export function sniffType(b: Buffer): SniffedType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.length >= 12 && b.toString("ascii", 4, 8) === "ftyp") {
    const brand = b.toString("ascii", 8, 12);
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heim", "heis"].includes(brand)) return "image/heic";
  }
  if (b.length >= 5 && b.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}

export interface CheckedFile {
  contentType: "image/jpeg" | "application/pdf";
  bytes: Buffer;
  pages: number;
  originalSha256: string;
  storedSha256: string;
  /** 6.11: processing version and mode for photos; null for PDFs (stored as uploaded). */
  imgprocVersion: string | null;
  imgprocMode: ImgprocMode | null;
  /** Photo fingerprints computed from the upload bytes (source "upload"); null for PDFs or when not computable. */
  uploadFingerprints: Record<FpVersion, string | null> | null;
}

export interface CheckOptions {
  /** Keep colour (6.11 steps 2-3 skipped). Ignored for PDFs. The claim pipeline never sets it since 1.14 (Q46:
   *  [컬러로 보관] removed, every archive is greyscale); kept for the imgproc version tests. */
  colorKeep?: boolean;
}

const fileError = (reason: string, slotId: string): never => precondition(reason, undefined, { slotId });

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => never): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => {
        try {
          onTimeout();
        } catch (e) {
          reject(e);
        }
      }, ms);
    }),
  ]);
}

/** Validate bytes and produce the stored version. Pure (no I/O) so it is unit-testable. */
export async function checkFileBytes(original: Buffer, slotId: string, opts: CheckOptions = {}): Promise<CheckedFile> {
  if (original.length === 0) fileError("file_empty", slotId);
  if (original.length > LIMITS.bytesPerFile) fileError("file_too_large", slotId);
  const type = sniffType(original);
  if (!type) fileError("file_type_not_allowed", slotId);
  const originalSha256 = sha256Hex(original);

  if (type === "application/pdf") {
    let pages = 0;
    try {
      const doc = await withTimeout(
        PDFDocument.load(original, { updateMetadata: false }),
        PDF_TIMEOUT_MS,
        () => fileError("file_timeout", slotId),
      );
      pages = doc.getPageCount();
    } catch (e: any) {
      if (e?.details?.reason) throw e;
      fileError("pdf_unreadable", slotId);
    }
    if (pages < 1) fileError("pdf_unreadable", slotId);
    if (pages > LIMITS.pdfMaxPages) fileError("pdf_too_many_pages", slotId);
    // PDFs are stored as uploaded; only images are re-encoded (10.3).
    return {
      contentType: "application/pdf",
      bytes: original,
      pages,
      originalSha256,
      storedSha256: originalSha256,
      imgprocVersion: null,
      imgprocMode: null,
      uploadFingerprints: null,
    };
  }

  if (type === "image/heic") fileError("heic_unsupported", slotId);
  let meta: Metadata;
  try {
    meta = await sharp(original, SHARP_OPTS).metadata();
  } catch {
    return fileError("image_unreadable", slotId);
  }
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (!w || !h) fileError("image_unreadable", slotId);
  if (w > LIMITS.imageMaxSide || h > LIMITS.imageMaxSide || w * h > LIMITS.imageMaxPixels) fileError("image_too_large", slotId);
  let processed: Awaited<ReturnType<typeof processPhoto>>;
  try {
    // Output carries no metadata (EXIF/XMP/ICC dropped: sharp default without withMetadata()).
    processed = await withTimeout(processPhoto(original, !!opts.colorKeep), IMAGE_TIMEOUT_SECONDS * 3 * 1000, () =>
      fileError("file_timeout", slotId),
    );
  } catch (e: any) {
    if (e?.details?.reason) throw e;
    if (/timeout/i.test(String(e?.message))) fileError("file_timeout", slotId);
    return fileError("image_unreadable", slotId);
  }
  // Fingerprints never block a submit: a failure leaves that version empty (the scan then reports "partial").
  const fps = await uploadFingerprints(original, processed.dh2Input).catch(() => ({ dh1: null, dh2: null }));
  return {
    contentType: "image/jpeg",
    bytes: processed.bytes,
    pages: 1,
    originalSha256,
    storedSha256: sha256Hex(processed.bytes),
    imgprocVersion: IMGPROC_VERSION,
    imgprocMode: processed.mode,
    uploadFingerprints: fps,
  };
}

/** Custom object metadata of a stored copy (read back by duplicates/scan.ts ensureFingerprints). */
export function storedObjectMetadata(lockId: string, c: CheckedFile): Record<string, string> {
  const m: Record<string, string> = { lockId };
  if (c.imgprocVersion) m.imgprocVersion = c.imgprocVersion;
  if (c.imgprocMode) m.imgprocMode = c.imgprocMode;
  if (c.uploadFingerprints?.dh1) m.fpDh1 = c.uploadFingerprints.dh1;
  if (c.uploadFingerprints?.dh2) m.fpDh2 = c.uploadFingerprints.dh2;
  if (c.uploadFingerprints) m.fpSource = "upload";
  return m;
}

export interface PinnedUpload {
  slotId: string;
  generation: string;
  sizeBytes: number;
}

/** Read the upload's metadata; the generation seen here is the one every later read uses. */
export async function pinUpload(slot: SlotDoc & { slotId: string }): Promise<PinnedUpload> {
  const f = bucket().file(slot.path);
  let meta: Record<string, any>;
  try {
    [meta] = await f.getMetadata();
  } catch (e: any) {
    if (e?.code === 404) return fileError("upload_missing", slot.slotId);
    throw e;
  }
  const sizeBytes = Number(meta.size ?? 0);
  if (sizeBytes > slot.maxBytes || sizeBytes > LIMITS.bytesPerFile) fileError("file_too_large", slot.slotId);
  return { slotId: slot.slotId, generation: String(meta.generation), sizeBytes };
}

export async function downloadPinned(path: string, pin: PinnedUpload): Promise<Buffer> {
  try {
    const [buf] = await bucket().file(path, { generation: pin.generation as any }).download();
    return buf;
  } catch (e: any) {
    if (e?.code === 404) return fileError("upload_missing", pin.slotId);
    throw e;
  }
}

export interface StoredCopy {
  path: string;
  generation: string;
  sizeBytes: number;
}

/** Write the checked bytes to claims/{claimId}/files/{fileId}/{lockId} only if no object exists there. */
export async function storeCopy(args: {
  claimId: string;
  fileId: string;
  lockId: string;
  fileName: string;
  checked: CheckedFile;
}): Promise<StoredCopy> {
  const path = `claims/${args.claimId}/files/${args.fileId}/${args.lockId}`;
  const f = bucket().file(path);
  await f.save(args.checked.bytes, {
    resumable: false,
    contentType: args.checked.contentType,
    preconditionOpts: { ifGenerationMatch: 0 },
    metadata: {
      contentDisposition: `attachment; filename="${args.fileName}"`,
      cacheControl: "private, max-age=0, no-store",
      metadata: storedObjectMetadata(args.lockId, args.checked),
    },
  });
  const [meta] = await f.getMetadata();
  return { path, generation: String(meta.generation), sizeBytes: args.checked.bytes.length };
}

/** Best-effort delete of this run's own copies after a rejected submit (only the generation we wrote). */
export async function deleteCopies(copies: StoredCopy[]): Promise<void> {
  await Promise.all(
    copies.map((c) =>
      bucket()
        .file(c.path)
        .delete({ ifGenerationMatch: c.generation as any })
        .catch(() => undefined),
    ),
  );
}

/** File names are generated, never taken from the user (10.3 사용자가 준 파일 이름은 정리해서 쓴다). */
export const storedFileName = (receiptNo: number, fileNo: number, type: CheckedFile["contentType"]) =>
  `receipt-${receiptNo}-${fileNo}.${type === "application/pdf" ? "pdf" : "jpg"}`;
