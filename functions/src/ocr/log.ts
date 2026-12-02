// Privacy-safe logging for the auto-read functions (design.md 6.9.6 로그와 오류, 6.9.10).
// Images, raw model output, read values, object paths and SDK error objects/messages/HTTP bodies are NEVER logged.
// Only a fixed event name and whitelisted numeric/fixed-code fields go out; anything else is dropped.
import { logger } from "firebase-functions/v2";
import { HttpsError } from "firebase-functions/v2/https";
import { fail } from "../lib/errors";

export interface OcrLogFields {
  code?: string;
  status?: string;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  images?: number;
  httpStatus?: number;
  // Stage timings (ocr_timing)
  totalMs?: number;
  checksMs?: number;
  pinMs?: number;
  reserveMs?: number;
  prepMs?: number;
  approveMs?: number;
  inferMs?: number;
  finishMs?: number;
  /** Coarse size class of the images sent (upper bound in KB: 256/512/1024/2048/4096/8192), never an exact size. */
  sizeKbBucket?: number;
}

const SIZE_BUCKETS_KB = [256, 512, 1024, 2048, 4096, 8192];
/** Size class for logs (22nd review I3: time, size class, result code only). */
export const sizeKbBucket = (bytes: number): number => SIZE_BUCKETS_KB.find((kb) => bytes <= kb * 1024) ?? 8192;

const NUMERIC = ["latencyMs", "inputTokens", "outputTokens", "images", "httpStatus", "totalMs", "checksMs", "pinMs", "reserveMs", "prepMs", "approveMs", "inferMs", "finishMs", "sizeKbBucket"] as const;
const CODE = /^[a-z_]{1,40}$/;

export function ocrLog(event: "ocr_infer" | "ocr_run" | "ocr_error" | "ocr_timing" | "ocr_warm", f: OcrLogFields): void {
  const out: Record<string, string | number> = {};
  for (const k of NUMERIC) {
    const v = f[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.round(v);
  }
  if (f.code && CODE.test(f.code)) out.code = f.code;
  if (f.status && CODE.test(f.status)) out.status = f.status;
  if (event === "ocr_error") logger.warn(event, out);
  else logger.info(event, out);
}

/**
 * Errors that are not our own HttpsErrors (Firestore/Storage/SDK) may carry document or object paths: they are
 * replaced by a fixed code before the framework could log or return them (6.9.6).
 */
export async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    ocrLog("ocr_error", { code: "internal" });
    return fail("internal", "ocr_internal");
  }
}
