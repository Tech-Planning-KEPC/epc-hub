// Receipt file checks and copying (design.md 6.5 step 4, 10.3 파일 검증).
// Each upload is read at a pinned object generation, its real type is sniffed from the bytes, images are decoded
// and re-encoded to JPEG (hidden content removed, size/pixel limits, decode timeout), PDFs are opened and their
// pages counted. The result is written to a per-execution path with ifGenerationMatch=0 so a late copy from
// another run can never overwrite a committed file.
import sharp, { type Metadata } from "sharp";
import { PDFDocument } from "pdf-lib";
import { LIMITS } from "../shared/constants";
import { bucket } from "../lib/firebase";
import { precondition } from "../lib/errors";
import { sha256Hex } from "../lib/links";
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
export async function checkFileBytes(original: Buffer, slotId: string): Promise<CheckedFile> {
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
    return { contentType: "application/pdf", bytes: original, pages, originalSha256, storedSha256: originalSha256 };
  }

  if (type === "image/heic") fileError("heic_unsupported", slotId);
  let meta: Metadata;
  try {
    meta = await sharp(original, { limitInputPixels: LIMITS.imageMaxPixels, failOn: "error" }).metadata();
  } catch {
    return fileError("image_unreadable", slotId);
  }
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (!w || !h) fileError("image_unreadable", slotId);
  if (w > LIMITS.imageMaxSide || h > LIMITS.imageMaxSide || w * h > LIMITS.imageMaxPixels) fileError("image_too_large", slotId);
  let bytes: Buffer;
  try {
    bytes = await sharp(original, { limitInputPixels: LIMITS.imageMaxPixels, failOn: "error" })
      .rotate() // apply EXIF orientation, then all metadata is dropped (sharp default)
      .jpeg({ quality: 85 })
      .timeout({ seconds: IMAGE_TIMEOUT_SECONDS })
      .toBuffer();
  } catch (e: any) {
    if (/timeout/i.test(String(e?.message))) fileError("file_timeout", slotId);
    return fileError("image_unreadable", slotId);
  }
  return { contentType: "image/jpeg", bytes, pages: 1, originalSha256, storedSha256: sha256Hex(bytes) };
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
      metadata: { lockId: args.lockId },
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
