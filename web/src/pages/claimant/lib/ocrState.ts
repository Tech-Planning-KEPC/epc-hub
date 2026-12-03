// Receipt auto-read on the claim form (design.md 6.9.1 입력칸 채우기 (1.14 단순화), 6.9.2 첨부 지문, 6.9.3 화면 쪽 흐름).
// Pure state functions only (no network, no timers) so the rules can be unit tested:
//   - read values go straight into EMPTY fields as normal values (no badge, no confirm step, no submit blocking)
//   - the screen remembers, invisibly, which fields were filled by auto-read and not touched since; only those are
//     replaced when the photo set changes (cleared when the new result lacks the field). Typed fields are never
//     overwritten.
//   - a response is applied only when its requestId and the card's attachment fingerprint match
//   - device storage keeps the form values as normal (no read results, no OCR bookkeeping)
import type { UiFile, UiForm, UiReceipt } from "./formModel";
import { longDate, tKo } from "../../../i18n";

/** Status checks every 2, 4, 8, 16 seconds; stop 45 seconds after the first request (6.9.3). */
export const POLL_DELAYS_MS = [2000, 4000, 8000, 16000] as const;
export const POLL_STOP_MS = 45_000;
export const MAX_PHOTOS_PER_READ = 3;
/** 6.9.1 읽는 동안 (I1): the card's date/merchant/amount are locked at most this long from the upload start. */
export const OCR_LOCK_MS = 20_000;

export type OcrField = "receiptAmount" | "receiptDate" | "merchant";
export const OCR_FIELDS: readonly OcrField[] = ["receiptAmount", "receiptDate", "merchant"];

/** Server response statuses (functions/src/ocr/model.ts ResponseStatus). */
export type ServerStatus = "ok" | "partial" | "unreadable" | "pending" | "expired" | "failed" | "discarded" | "stale" | "disabled" | "limited";
/** Internal phase of a card (never shown): idle, reading (start sent), slow (45 s passed), error, or a server status. */
export type OcrPhase = "idle" | "reading" | "slow" | "error" | ServerStatus;

export interface SuggestResponse {
  requestId: string | null;
  runRef: string | null;
  runId: string | null;
  status: ServerStatus;
  canRetry: boolean;
  retryAfter: number | null;
  totalCents: number | null;
  receiptDate: string | null;
  merchant: string | null;
}

/** Values as the form shows them ("12.34", "2026-03-04", merchant text). */
export interface ReadValues {
  receiptAmount: string | null;
  receiptDate: string | null;
  merchant: string | null;
}

export interface ReceiptOcr {
  /** Fields filled by auto-read and not changed by the user since (invisible provenance). */
  auto: Partial<Record<OcrField, true>>;
  /** Attachment fingerprint the auto-filled values came from ("" = none). */
  autoFp: string;
  /** Attachment fingerprint of the current request/result ("" = no photo). */
  fp: string;
  runRef: string | null;
  runId: string | null;
  phase: OcrPhase;
  /** Last request sent for this card; only its response is applied. */
  reqId: string | null;
  /** When the current start was sent (for the 45 s stop). */
  startedAt: number | null;
  /**
   * Input lock deadline of the current photo set (I1): set when a photo upload starts (upload start + 20 s), cleared
   * on the result, a failure, a photo removal or when the deadline passes. null = not locked.
   */
  lockUntil?: number | null;
}

export const emptyOcr = (fp = ""): ReceiptOcr => ({ auto: {}, autoFp: "", fp, runRef: null, runId: null, phase: "idle", reqId: null, startedAt: null, lockUntil: null });

/** The field holds an auto-read value the user has not touched. */
export const isAutoFilled = (r: UiReceipt, f: OcrField) => !!r.ocr?.auto[f];

// ---------- photos and the attachment fingerprint (6.9.2) ----------

/** New, uploaded photos of the card (revision drafts read only these; PDFs are never read). */
export function readablePhotos(r: Pick<UiReceipt, "files">): UiFile[] {
  return r.files.filter((f) => f.kind === "new" && f.status === "done" && !!f.slotId && f.contentType.startsWith("image/"));
}

/** Sorted "slotId#generation" of the uploaded photos: order alone does not change it. */
export function fingerprintOf(r: Pick<UiReceipt, "files">): string {
  return readablePhotos(r)
    .map((f) => `${f.slotId}#${f.generation ?? ""}`)
    .sort()
    .join("|");
}

/**
 * The card's date/merchant/amount are locked because its photos are being read (6.9.1 읽는 동안, I1). The lock of a
 * photo set starts with its upload (startLock) and ends with the result, a failure, a photo removal, the feature being
 * off, or 20 seconds after the upload started, whichever comes first. Other fields and other cards are never locked.
 */
export function isOcrBusy(r: Pick<UiReceipt, "ocr">, available: boolean, nowMs: number = Date.now()): boolean {
  if (!available) return false;
  const until = r.ocr?.lockUntil;
  return typeof until === "number" && nowMs < until;
}

/** A photo upload of this card starts: lock its read fields until upload start + 20 s (a new photo set, a new deadline). */
export function startLock(r: UiReceipt, nowMs: number): UiReceipt {
  const o = r.ocr ?? emptyOcr(fingerprintOf(r));
  return { ...r, ocr: { ...o, lockUntil: nowMs + OCR_LOCK_MS } };
}

/** Release the lock now (result, failure, photo removed or upload failed). */
export function releaseLock(r: UiReceipt): UiReceipt {
  return r.ocr?.lockUntil != null ? { ...r, ocr: { ...r.ocr, lockUntil: null } } : r;
}

/** The 20-second deadline passed: release (a later result still fills only empty / untouched auto fields). */
export function expireLock(r: UiReceipt, nowMs: number): UiReceipt {
  const until = r.ocr?.lockUntil;
  return typeof until === "number" && nowMs >= until ? releaseLock(r) : r;
}

/** A new photo of the card is still uploading (a newer photo set is on its way). */
const uploadingPhoto = (r: Pick<UiReceipt, "files">) =>
  r.files.some((f) => f.kind === "new" && f.status === "uploading" && f.contentType.startsWith("image/"));

export const slotIdsToRead = (r: Pick<UiReceipt, "files">) => readablePhotos(r).slice(0, MAX_PHOTOS_PER_READ).map((f) => f.slotId!);

// ---------- values ----------

export function toReadValues(resp: Pick<SuggestResponse, "totalCents" | "receiptDate" | "merchant">): ReadValues {
  return {
    receiptAmount: typeof resp.totalCents === "number" ? (resp.totalCents / 100).toFixed(2) : null,
    receiptDate: resp.receiptDate ?? null,
    merchant: resp.merchant ?? null,
  };
}

const fieldValue = (r: UiReceipt, f: OcrField): string => (f === "merchant" ? (r.noMerchant ? "" : r.merchant) : r[f]);
const isEmpty = (r: UiReceipt, f: OcrField) => (f === "merchant" ? !r.noMerchant && !r.merchant.trim() : !r[f].trim());

function withValue(r: UiReceipt, f: OcrField, v: string): UiReceipt {
  if (f === "merchant") return { ...r, merchant: v, noMerchant: false };
  return { ...r, [f]: v };
}

/** Empty every auto-filled (untouched) field and forget the marks. */
function clearAuto(r: UiReceipt, o: ReceiptOcr): UiReceipt {
  let next: UiReceipt = r;
  for (const f of OCR_FIELDS) if (o.auto[f]) next = withValue(next, f, "");
  return { ...next, ocr: { ...o, auto: {}, autoFp: "" } };
}

// ---------- requests and responses ----------

/** Record a request about to be sent; only its response will be applied. Auto-fill marks carry over. */
export function beginRequest(r: UiReceipt, a: { reqId: string; nowMs: number; kind: "start" | "status" }): UiReceipt {
  const fp = fingerprintOf(r);
  const base = r.ocr
    ? r.ocr.fp === fp
      ? r.ocr
      : { ...emptyOcr(fp), auto: r.ocr.auto, autoFp: r.ocr.autoFp, lockUntil: r.ocr.lockUntil ?? null }
    : emptyOcr(fp);
  const sending = a.kind === "start";
  return {
    ...r,
    ocr: {
      ...base,
      reqId: a.reqId,
      phase: sending ? "reading" : base.phase === "idle" ? "pending" : base.phase,
      startedAt: sending ? a.nowMs : (base.startedAt ?? a.nowMs),
    },
  };
}

/** A response belongs to the card only with the same request id and the same photos. */
export function acceptable(r: UiReceipt, requestId: string | null): boolean {
  const o = r.ocr;
  return !!o && !!requestId && o.reqId === requestId && o.fp === fingerprintOf(r);
}

const FINAL_NO_VALUES = new Set<OcrPhase>(["unreadable", "expired", "failed", "discarded", "stale", "disabled", "limited", "error"]);

/**
 * Apply a server response (when acceptable). Untouched auto-filled fields take the new value (or are emptied when
 * the result lacks it); empty fields are filled and marked. Typed fields are never changed. A final answer without
 * values empties auto-filled fields that came from other photos.
 */
export function applyResponse(r: UiReceipt, resp: SuggestResponse): UiReceipt {
  if (!acceptable(r, resp.requestId)) return r;
  const o = r.ocr!;
  let next: UiReceipt = r;
  let auto = o.auto;
  let autoFp = o.autoFp;
  if (resp.status === "ok" || resp.status === "partial") {
    const read = toReadValues(resp);
    auto = { ...auto };
    for (const f of OCR_FIELDS) {
      const v = read[f];
      if (auto[f]) {
        next = withValue(next, f, v ?? "");
        if (v === null) delete auto[f];
      } else if (v !== null && isEmpty(next, f)) {
        next = withValue(next, f, v);
        auto[f] = true;
      }
    }
    autoFp = o.fp;
  } else if (FINAL_NO_VALUES.has(resp.status) && autoFp && autoFp !== o.fp) {
    const cleared = clearAuto(next, o);
    next = cleared;
    auto = {};
    autoFp = "";
  }
  return {
    ...next,
    ocr: {
      ...o,
      auto,
      autoFp,
      phase: resp.status,
      runRef: resp.runRef ?? (resp.status === "stale" ? null : o.runRef),
      runId: resp.runId ?? o.runId,
      // Any answer but "pending" ends the read of this photo set: release the input lock (I1), unless a newer
      // photo is still uploading (its own set keeps the lock).
      lockUntil: resp.status === "pending" || uploadingPhoto(r) ? (o.lockUntil ?? null) : null,
    },
  };
}

/** The call itself failed (no response): fields stay as they are, except stale auto values of other photos. */
export function applyCallError(r: UiReceipt, requestId: string): UiReceipt {
  if (!r.ocr || r.ocr.reqId !== requestId) return r;
  const o = { ...r.ocr, phase: "error" as const, lockUntil: uploadingPhoto(r) ? (r.ocr.lockUntil ?? null) : null };
  return o.autoFp && o.autoFp !== o.fp ? clearAuto({ ...r, ocr: o }, o) : { ...r, ocr: o };
}

/** 45 seconds after the first request: stop checking (internal only). */
export function markSlow(r: UiReceipt, requestStartedAt: number): UiReceipt {
  const o = r.ocr;
  if (!o || o.startedAt !== requestStartedAt) return r;
  if (o.phase !== "reading" && o.phase !== "pending") return r;
  return { ...r, ocr: { ...o, phase: "slow" } };
}

// ---------- user actions ----------

/** Fields whose value the user changed are no longer auto-filled: they are never overwritten again. */
export function markManual(prev: UiReceipt, next: UiReceipt): UiReceipt {
  if (!next.ocr) return next;
  let auto = next.ocr.auto;
  for (const f of OCR_FIELDS) {
    const changed = fieldValue(prev, f) !== fieldValue(next, f) || (f === "merchant" && prev.noMerchant !== next.noMerchant);
    if (changed && auto[f]) {
      auto = { ...auto };
      delete auto[f];
    }
  }
  return auto === next.ocr.auto ? next : { ...next, ocr: { ...next.ocr, auto } };
}

/**
 * Photos added, removed or replaced (attachment fingerprint changed): late responses for the old photos are dropped.
 * Auto-filled values stay until the new result replaces them; with no photo left they are emptied at once.
 */
export function syncPhotos(r: UiReceipt): UiReceipt {
  const fp = fingerprintOf(r);
  if (!r.ocr || r.ocr.fp === fp) return r;
  // The lock stays: the photo set's own upload just finished (its read starts next). Removals release it (releaseLock).
  const o: ReceiptOcr = { ...emptyOcr(fp), auto: r.ocr.auto, autoFp: r.ocr.autoFp, lockUntil: r.ocr.lockUntil ?? null };
  return fp ? { ...r, ocr: o } : clearAuto({ ...r, ocr: o }, o);
}

// ---------- submit, storage ----------

/** The card's last runRef for the submitted photos (6.9.7); null when the photos changed since. */
export function runRefForSubmit(r: UiReceipt): string | null {
  const o = r.ocr;
  return o && o.runRef && o.fp && o.fp === fingerprintOf(r) ? o.runRef : null;
}

/**
 * Device storage (8.1, 6.9.1 as of 1.20.1): photos are never stored, so the values read from them are not stored
 * either. Untouched auto-filled date/merchant/amount are dropped; values the person typed or edited stay. Otherwise a
 * restored card would carry an old photo's values as if typed, and a new photo could not fill those fields.
 */
export const storableReceipt = (r: UiReceipt): UiReceipt => ({ ...(r.ocr ? clearAuto(r, r.ocr) : r), ocr: null });

/** Cards with at least one untouched auto-filled field (tests, diagnostics). */
export const cardsWithAutoValues = (f: Pick<UiForm, "receipts">) => f.receipts.filter((r) => OCR_FIELDS.some((x) => isAutoFilled(r, x)));

// ---------- polling (6.9.3) ----------

/** Time of the n-th status check (0-based) after a request sent at `startedAt`, or null when checks stop. */
export function pollAt(startedAt: number, attempt: number): number | null {
  if (attempt < 0 || attempt >= POLL_DELAYS_MS.length) return null;
  const offset = POLL_DELAYS_MS.slice(0, attempt + 1).reduce((s, d) => s + d, 0);
  return offset > POLL_STOP_MS ? null : startedAt + offset;
}

// ---------- texts ----------

/** "2026-03-04" -> "2026년 3월 4일" (review screen). */
export const koreanDateText = (d: string | null | undefined) => longDate(tKo, d);

let reqSeq = 0;
/** Request ids for suggestReceiptFields (server: /^[A-Za-z0-9_-]{8,64}$/). */
export function newOcrRequestId(prefix = "q"): string {
  const rnd = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `${prefix}_${Date.now().toString(36)}_${(reqSeq++).toString(36)}_${rnd}`;
}
