// Receipt auto-read on the claim form (design.md 6.9.1 화면 규칙, 6.9.2 첨부 지문, 6.9.3 화면 쪽 흐름).
// Pure state functions only (no network, no timers) so the rules can be unit tested:
//   - per-field provenance: 직접 입력 / 자동 입력(확인 전) / 자동 입력(확인함) / 이전 사진 기준 확인 · 다시 확인 필요
//   - a response is applied only when its requestId, the screen session and the card's attachment fingerprint match
//   - a response fills EMPTY fields only; filled fields get a "영수증에서 읽은 값 … [사진과 일치, 적용]" suggestion
//   - [사진과 확인했습니다] confirms the values visible at that moment; later responses never change that set
//   - a photo change clears unconfirmed values and turns confirmed ones into "다시 확인 필요"
//   - device storage keeps confirmed values only
import { parseDollarsToCents } from "@shared/money";
import type { UiFile, UiForm, UiReceipt } from "./formModel";

/** Shared with the server (functions/src/shared/constants.ts); the notice text below is that version. */
import { OCR_NOTICE_VERSION } from "@shared/constants";
export { OCR_NOTICE_VERSION };
export const OCR_NOTICE_TEXT =
  "사진에서 날짜·금액·상호를 자동으로 읽어 채울 수 있습니다. 켜면 영수증 사진이 Google Cloud AI(미국)로 보내져 읽힙니다. 이미 보낸 사진은 나중에 꺼도 회수되지 않습니다.";
export const OCR_OFF_SAVE_FAILED_TEXT =
  "이 화면에서는 더 보내지 않습니다. 서버에 끄기가 저장되었는지는 확인하지 못했습니다. 다른 창에서 이 청구서를 열어 두었다면 닫아 주세요";

/** Status checks every 2, 4, 8, 16 seconds; stop 45 seconds after the first request (6.9.3). */
export const POLL_DELAYS_MS = [2000, 4000, 8000, 16000] as const;
export const POLL_STOP_MS = 45_000;
export const MAX_PHOTOS_PER_READ = 3;

export type OcrField = "receiptAmount" | "receiptDate" | "merchant";
export const OCR_FIELDS: readonly OcrField[] = ["receiptAmount", "receiptDate", "merchant"];

/** manual = 직접 입력, auto = 자동 입력(확인 전), confirmed = 자동 입력(확인함), recheck = 이전 사진 기준 확인. */
export type Prov = "manual" | "auto" | "confirmed" | "recheck";

export const PROV_TEXT: Record<Prov, string> = {
  manual: "직접 입력",
  auto: "자동 입력 · 확인 필요",
  confirmed: "자동 입력(확인함)",
  recheck: "이전 사진 기준 확인 · 다시 확인 필요",
};

/** Server response statuses (functions/src/ocr/model.ts ResponseStatus). */
export type ServerStatus = "ok" | "partial" | "unreadable" | "pending" | "expired" | "failed" | "discarded" | "stale" | "disabled" | "limited";
/** Screen phase of a card: idle, reading (start/retry sent), slow (45 s passed), error (call failed), or a server status. */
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
  /** Per-field provenance; a missing field is "manual". */
  prov: Partial<Record<OcrField, Prov>>;
  /** Attachment fingerprint this state belongs to ("" = no photo). */
  fp: string;
  /** Last applied read for `fp` (suggestions, review panel). */
  read: ReadValues | null;
  /** [사진과 확인했습니다] was pressed for `fp`: later responses do not change the values. */
  frozen: boolean;
  runRef: string | null;
  runId: string | null;
  phase: OcrPhase;
  canRetry: boolean;
  retryAfter: number | null;
  /** Last request sent for this card; only its response is applied. */
  reqId: string | null;
  /** Screen session (bumped on every on/off) of the last request. */
  session: number;
  /** When the current start/retry was sent (for the 45 s stop). */
  startedAt: number | null;
  /** Reason code of a failed call (ocr_slot_unavailable, ...). */
  errorReason: string | null;
}

export const emptyOcr = (fp = ""): ReceiptOcr => ({
  prov: {},
  fp,
  read: null,
  frozen: false,
  runRef: null,
  runId: null,
  phase: "idle",
  canRetry: false,
  retryAfter: null,
  reqId: null,
  session: 0,
  startedAt: null,
  errorReason: null,
});

export const provOf = (r: UiReceipt, f: OcrField): Prov => r.ocr?.prov[f] ?? "manual";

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

export const slotIdsToRead = (r: Pick<UiReceipt, "files">) => readablePhotos(r).slice(0, MAX_PHOTOS_PER_READ).map((f) => f.slotId!);

/** Revision card with kept files and new photos: the read values come from the new photos only. */
export const isMixedCard = (r: Pick<UiReceipt, "files">) => r.files.some((f) => f.kind === "existing") && readablePhotos(r).length > 0;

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

function sameValue(f: OcrField, a: string, b: string): boolean {
  if (f === "receiptAmount") {
    const x = parseDollarsToCents(a);
    return x !== null && x === parseDollarsToCents(b);
  }
  if (f === "merchant") return a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");
  return a === b;
}

function withValue(r: UiReceipt, f: OcrField, v: string): UiReceipt {
  if (f === "merchant") return { ...r, merchant: v, noMerchant: false };
  return { ...r, [f]: v };
}

// ---------- requests and responses ----------

/** Record a request about to be sent; only its response will be applied. */
export function beginRequest(r: UiReceipt, a: { reqId: string; session: number; nowMs: number; kind: "start" | "retry" | "status" }): UiReceipt {
  const fp = fingerprintOf(r);
  const base = r.ocr && r.ocr.fp === fp ? r.ocr : emptyOcr(fp);
  const sending = a.kind !== "status";
  return {
    ...r,
    ocr: {
      ...base,
      reqId: a.reqId,
      session: a.session,
      phase: sending ? "reading" : base.phase === "idle" ? "pending" : base.phase,
      startedAt: sending ? a.nowMs : (base.startedAt ?? a.nowMs),
      errorReason: null,
      ...(sending ? { canRetry: false, retryAfter: null } : {}),
    },
  };
}

/** A response belongs to the card only with the same request id, the same screen session and the same photos. */
export function acceptable(r: UiReceipt, requestId: string | null, session: number, currentSession: number): boolean {
  const o = r.ocr;
  return !!o && !!requestId && o.reqId === requestId && o.session === session && session === currentSession && o.fp === fingerprintOf(r);
}

/**
 * Apply a server response (when acceptable). New values fill empty fields only, as "자동 입력(확인 전)". After the
 * card was confirmed (frozen), a response only updates the read values shown as suggestions.
 */
export function applyResponse(r: UiReceipt, resp: SuggestResponse, session: number, currentSession: number): UiReceipt {
  if (!acceptable(r, resp.requestId, session, currentSession)) return r;
  const o = r.ocr!;
  const withVals = resp.status === "ok" || resp.status === "partial";
  let next: UiReceipt = r;
  let prov = { ...o.prov };
  let read = o.read;
  if (withVals) {
    read = toReadValues(resp);
    if (!o.frozen) {
      for (const f of OCR_FIELDS) {
        const v = read[f];
        if (v === null || !isEmpty(next, f)) continue;
        next = withValue(next, f, v);
        prov = { ...prov, [f]: "auto" };
      }
    }
  }
  return {
    ...next,
    ocr: {
      ...o,
      prov,
      read,
      phase: resp.status,
      runRef: resp.runRef ?? (resp.status === "stale" ? null : o.runRef),
      runId: resp.runId ?? o.runId,
      canRetry: resp.canRetry,
      retryAfter: resp.retryAfter,
      errorReason: null,
    },
  };
}

/** The call itself failed (no response): show the reason in small text, keep the card usable. */
export function applyCallError(r: UiReceipt, requestId: string, reason: string): UiReceipt {
  if (!r.ocr || r.ocr.reqId !== requestId) return r;
  return { ...r, ocr: { ...r.ocr, phase: "error", errorReason: reason, canRetry: false, retryAfter: null } };
}

/** 45 seconds after the first request: stop checking and say so ("아직 읽는 중입니다…"). */
export function markSlow(r: UiReceipt, requestStartedAt: number): UiReceipt {
  const o = r.ocr;
  if (!o || o.startedAt !== requestStartedAt) return r;
  if (o.phase !== "reading" && o.phase !== "pending") return r;
  return { ...r, ocr: { ...o, phase: "slow" } };
}

// ---------- user actions ----------

/** Fields whose value the user changed become 직접 입력 (6.9.1). */
export function markManual(prev: UiReceipt, next: UiReceipt): UiReceipt {
  if (!next.ocr) return next;
  let prov = next.ocr.prov;
  for (const f of OCR_FIELDS) {
    const changed = fieldValue(prev, f) !== fieldValue(next, f) || (f === "merchant" && prev.noMerchant !== next.noMerchant);
    if (changed && (prov[f] ?? "manual") !== "manual") prov = { ...prov, [f]: "manual" };
  }
  return prov === next.ocr.prov ? next : { ...next, ocr: { ...next.ocr, prov } };
}

/** [사진과 확인했습니다]: the values visible now become the card's confirmed values (frozen against later responses). */
export function confirmCard(r: UiReceipt): UiReceipt {
  if (!r.ocr) return r;
  const prov = { ...r.ocr.prov };
  for (const f of OCR_FIELDS) if (prov[f] === "auto" || prov[f] === "recheck") prov[f] = "confirmed";
  return { ...r, ocr: { ...r.ocr, prov, frozen: true } };
}

/** [사진과 일치, 적용]: only that field takes the read value and becomes 자동 입력(확인함). */
export function applySuggestion(r: UiReceipt, f: OcrField): UiReceipt {
  const v = r.ocr?.read?.[f];
  if (!r.ocr || v === null || v === undefined) return r;
  return { ...withValue(r, f, v), ocr: { ...r.ocr, prov: { ...r.ocr.prov, [f]: "confirmed" } } };
}

/** The read value to offer under a filled field (직접 입력 or 확인함) when it differs; null otherwise. */
export function suggestionFor(r: UiReceipt, f: OcrField): string | null {
  const o = r.ocr;
  const v = o?.read?.[f];
  if (!o || v === null || v === undefined || o.fp !== fingerprintOf(r)) return null;
  const p = provOf(r, f);
  if (p !== "manual" && p !== "confirmed") return null;
  if (isEmpty(r, f)) return null;
  return sameValue(f, fieldValue(r, f), v) ? null : v;
}

/**
 * Photos added, removed or replaced (attachment fingerprint changed): unconfirmed values are cleared at once,
 * confirmed values stay but need a new check, typed values stay. Late responses for the old photos are dropped.
 */
export function syncPhotos(r: UiReceipt): UiReceipt {
  const fp = fingerprintOf(r);
  if (!r.ocr || r.ocr.fp === fp) return r;
  let next: UiReceipt = r;
  const prov: Partial<Record<OcrField, Prov>> = {};
  for (const f of OCR_FIELDS) {
    const p = r.ocr.prov[f];
    if (p === "auto") next = f === "merchant" ? { ...next, merchant: "" } : { ...next, [f]: "" };
    else if (p === "confirmed" || p === "recheck") prov[f] = "recheck";
  }
  return { ...next, ocr: { ...emptyOcr(fp), prov } };
}

/**
 * Switch turned off: stop (late responses are dropped because reqId is cleared), clear unconfirmed values so they
 * do not block the submit. Confirmed and typed values stay.
 */
export function turnOffCard(r: UiReceipt): UiReceipt {
  if (!r.ocr) return r;
  let next: UiReceipt = r;
  const prov = { ...r.ocr.prov };
  for (const f of OCR_FIELDS) {
    if (prov[f] !== "auto") continue;
    next = f === "merchant" ? { ...next, merchant: "" } : { ...next, [f]: "" };
    delete prov[f];
  }
  return { ...next, ocr: { ...r.ocr, prov, read: null, reqId: null, phase: "idle", canRetry: false, retryAfter: null, startedAt: null } };
}

// ---------- submit blocking, review, storage ----------

export const needsConfirm = (r: UiReceipt) => OCR_FIELDS.some((f) => provOf(r, f) === "auto" || provOf(r, f) === "recheck");

/** Cards that still need [사진과 확인했습니다] (in card order). */
export const cardsNeedingConfirm = (f: Pick<UiForm, "receipts">) => f.receipts.filter(needsConfirm);

/** The card used auto-read values (review panel shows its photos next to the values). */
export const hadAutoValues = (r: UiReceipt) => OCR_FIELDS.some((f) => provOf(r, f) !== "manual");

/** The card's last runRef for the submitted photos (6.9.7); null when the photos changed since. */
export function runRefForSubmit(r: UiReceipt): string | null {
  const o = r.ocr;
  return o && o.runRef && o.fp && o.fp === fingerprintOf(r) ? o.runRef : null;
}

/** Device storage keeps confirmed values only: unconfirmed and "다시 확인 필요" values and read results are dropped. */
export function storableReceipt(r: UiReceipt): UiReceipt {
  let next: UiReceipt = r;
  for (const f of OCR_FIELDS) {
    const p = provOf(r, f);
    if (p === "auto" || p === "recheck") next = f === "merchant" ? { ...next, merchant: "" } : { ...next, [f]: "" };
  }
  return { ...next, ocr: null };
}

// ---------- polling (6.9.3) ----------

/** Time of the n-th status check (0-based) after a request sent at `startedAt`, or null when checks stop. */
export function pollAt(startedAt: number, attempt: number): number | null {
  if (attempt < 0 || attempt >= POLL_DELAYS_MS.length) return null;
  const offset = POLL_DELAYS_MS.slice(0, attempt + 1).reduce((s, d) => s + d, 0);
  return offset > POLL_STOP_MS ? null : startedAt + offset;
}

/** [다시 읽기] only when the server said a retry is possible and retryAfter has passed; never for unreadable. */
export function retryVisible(o: ReceiptOcr | null | undefined, nowMs: number): boolean {
  if (!o || !o.canRetry || o.phase === "unreadable" || o.phase === "ok" || o.phase === "partial") return false;
  return o.retryAfter === null || o.retryAfter <= nowMs;
}

/** [새로 읽기] after a stale answer or no result: the screen never sends start by itself. */
export const renewVisible = (o: ReceiptOcr | null | undefined) => !!o && (o.phase === "stale" || o.phase === "error");

// ---------- texts ----------

const NOT_READ = "자동으로 읽지 못했습니다. 직접 입력해 주세요";

export const OCR_REASON_TEXT: Record<string, string> = {
  ocr_slot_unavailable: "이 사진은 자동으로 읽을 수 없습니다. 직접 입력해 주세요",
  ocr_pdf_unsupported: "PDF는 자동으로 읽지 않습니다. 직접 입력해 주세요",
  ocr_retry_not_allowed: "더 다시 읽을 수 없습니다. 직접 입력해 주세요",
  ocr_duplicate_slot: "같은 사진이 두 번 들어 있습니다. 직접 입력해 주세요",
  ocr_internal: NOT_READ,
  limited: "지금은 자동 읽기 한도에 걸렸습니다. 직접 입력해 주세요",
  disabled: "자동 읽기가 꺼져 있습니다. 직접 입력해 주세요",
};

/** Small status line under the card (no dialogs, 6.9.1 실패해도 작성은 그대로). */
export function phaseText(o: ReceiptOcr | null | undefined): string | null {
  if (!o) return null;
  switch (o.phase) {
    case "idle":
    case "ok":
      return null;
    case "reading":
    case "pending":
      return "사진을 읽는 중입니다…";
    case "slow":
      return "아직 읽는 중입니다. 직접 입력해도 됩니다";
    case "partial":
      return "일부만 읽었습니다. 나머지는 직접 입력해 주세요";
    case "limited":
      return OCR_REASON_TEXT.limited;
    case "disabled":
      return OCR_REASON_TEXT.disabled;
    case "error":
      return (o.errorReason && OCR_REASON_TEXT[o.errorReason]) || NOT_READ;
    default:
      return NOT_READ;
  }
}

/** "2026-03-04" -> "2026년 3월 4일" (unambiguous date display, 6.9.1). */
export const koreanDateText = (d: string | null | undefined) => {
  const m = d ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(d) : null;
  return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : "";
};

/** Text of a read value as shown under a field ("$12.34", "2026년 3월 4일", merchant as plain text). */
export function readValueText(f: OcrField, v: string): string {
  if (f === "receiptAmount") return `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (f === "receiptDate") return koreanDateText(v);
  return v;
}

// ---------- consent prompt (6.9.1 사전 안내와 켜기) ----------

/** In normal mode a device that turned it on before (same notice version) only highlights [켜기]; public mode never. */
export const highlightOn = (publicDevice: boolean, remembered: string | null) => !publicDevice && remembered === OCR_NOTICE_VERSION;

/**
 * The screen's last known consent gen (6.9.1 동의 세대): the larger of what it holds and a newer server answer
 * (createDraft / startClaimRevision / getClaimForEdit `ocrConsentGen`, setOcrConsent replies). The gen never goes
 * down on the server, so a smaller or missing value never lowers it. Seeding only avoids a needless refusal of the
 * first [켜기] after a reload or remount; the screen still opens off.
 */
export function latestConsentGen(held: number | null | undefined, incoming: number | null | undefined): number {
  const ok = (g: number | null | undefined) => (typeof g === "number" && Number.isSafeInteger(g) && g >= 0 ? g : 0);
  return Math.max(ok(held), ok(incoming));
}

let reqSeq = 0;
/** Request ids for setOcrConsent / suggestReceiptFields (server: /^[A-Za-z0-9_-]{8,64}$/). */
export function newOcrRequestId(prefix = "q"): string {
  const rnd = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `${prefix}_${Date.now().toString(36)}_${(reqSeq++).toString(36)}_${rnd}`;
}
