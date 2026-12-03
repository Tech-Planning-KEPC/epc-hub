// Documents, keys and the shared state table of the receipt auto-read (design.md 5.9 drafts/{id}/ocr, 6.9.3).
import type { DocumentReference, Timestamp } from "firebase-admin/firestore";
import { db } from "../lib/firebase";
import { sha256Hex } from "../lib/links";
import {
  OCR_CONSENT_DOC,
  OCR_ENDPOINT_HOST,
  OCR_LIMITS,
  OCR_PREPROC_VERSION,
  OCR_RESPONSE_SCHEMA_VERSION,
  OCR_USAGE_DOC,
  OCR_WARM_DOC,
} from "./constants";
import type { OcrSettings } from "./settings";
import type { TxnServerDoc } from "../lib/txnMatch";

/** drafts/{draftId}/ocr/_consent (6.9.1 서버의 켜기 기록). No values, no photos. */
export interface OcrConsentDoc {
  on: boolean;
  noticeVersion: string | null;
  /** +1 for every accepted on/off request (even when the state does not change); never goes down. */
  consentGen: number;
  lastRequestId: string | null;
  at: Timestamp;
}

/** drafts/{draftId}/ocr/_usage: per-draft usage counter (40 per draft). */
export interface OcrDraftUsageDoc {
  count: number;
}

export interface PinnedSlot {
  slotId: string;
  path: string;
  /** Object generation pinned at step 3 (string, as Storage reports it). */
  generation: string;
}

export interface OcrResultValues {
  totalCents: number | null;
  receiptDate: string | null;
  merchant: string | null;
}

export type ReadOutcome = "ok" | "partial" | "unreadable";

/** drafts/{draftId}/ocr/{runKey}. The terminal status is written only by the run itself (its runId). */
export interface OcrRunDoc {
  status: "running" | "done" | "failed" | "discarded";
  runId: string;
  leaseUntil: Timestamp;
  slotSetKey: string;
  specHash: string;
  slots: PinnedSlot[];
  settingsGen: number;
  consentGen: number;
  modelId: string;
  retryCount: number;
  /** Retry records of this key (at most 2): a repeated retryId returns the current state. */
  retries: { retryId: string; runId: string }[];
  startedAt: Timestamp;
  /** Set by "done". */
  outcome?: ReadOutcome | null;
  result?: OcrResultValues | null;
  latencyMs?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  doneAt?: Timestamp | null;
  /** Fixed code for failed/discarded (never an SDK message). */
  endCode?: string | null;
  /** Set when the run was sent asking for transaction info (txnMatch >= record at send time). */
  txnAsked?: boolean;
  /**
   * 1.17 거래 식별 정보: HMACs only (lib/txnMatch.ts), SERVER-ONLY. Never copied into any response (response()/bare()
   * build the public shape field by field), log, mail, CSV, audit or statistics.
   */
  txnServer?: TxnServerDoc | null;
}

export const ocrCol = (draftId: string) => db.collection(`drafts/${draftId}/ocr`);
export const consentRef = (draftId: string) => ocrCol(draftId).doc(OCR_CONSENT_DOC) as DocumentReference<OcrConsentDoc>;
export const draftUsageRef = (draftId: string) => ocrCol(draftId).doc(OCR_USAGE_DOC) as DocumentReference<OcrDraftUsageDoc>;
export const warmRef = (draftId: string) => ocrCol(draftId).doc(OCR_WARM_DOC) as DocumentReference<{ lastWarmAt: Timestamp }>;
export const runRef = (draftId: string, key: string) => ocrCol(draftId).doc(key) as DocumentReference<OcrRunDoc>;

/** The spec part of the run (6.9.3 실행 사양): model, endpoint, prompt, preprocessing and response schema versions. */
export function specHashOf(s: Pick<OcrSettings, "model" | "promptVersion">): string {
  return sha256Hex(JSON.stringify(["spec", s.model, OCR_ENDPOINT_HOST, s.promptVersion, OCR_PREPROC_VERSION, OCR_RESPONSE_SCHEMA_VERSION])).slice(0, 40);
}

/** Hash of the sorted slot paths (lost-response lookup key). Order of the slots does not matter. */
export function slotSetKeyOf(paths: string[]): string {
  return sha256Hex(JSON.stringify(["slots", [...paths].sort()])).slice(0, 40);
}

/**
 * Run key = hash(sorted "path#generation", spec (model, endpoint, prompt, preprocessing, schema), settingsGen,
 * consentGen). Same photos in another order give the same key; any version or generation change gives a new key.
 */
export function runKeyOf(slots: Pick<PinnedSlot, "path" | "generation">[], s: Pick<OcrSettings, "model" | "promptVersion" | "generation">, consentGen: number): string {
  const pins = slots.map((p) => `${p.path}#${p.generation}`).sort();
  return `r_${sha256Hex(JSON.stringify(["run", pins, specHashOf(s), s.generation, consentGen])).slice(0, 48)}`;
}

export type ResponseStatus =
  | "ok"
  | "partial"
  | "unreadable"
  | "pending"
  | "expired"
  | "failed"
  | "discarded"
  | "stale"
  | "disabled"
  | "limited";

export interface CurrentSpec {
  settingsGen: number;
  consentGen: number;
  specHash: string;
}

export interface RunState {
  status: ResponseStatus;
  canRetry: boolean;
  /** ms since epoch, or null. */
  retryAfter: number | null;
}

/**
 * The ONE state table used by responses and by the reservation (6.9.3 응답의 재시도 정보).
 *   running, lease live        -> pending,  no retry, retryAfter = lease end
 *   running, lease over        -> expired,  retry if retryCount < 2 (retryAfter now), else none
 *   failed / discarded         -> same,     retry if retryCount < 2
 *   done (ok/partial/unreadable)-> outcome, never (whatever lease is left)
 *   other consent/settings generation or specHash -> stale, no retry
 */
export function runState(run: OcrRunDoc, cur: CurrentSpec, nowMs: number): RunState {
  if (run.consentGen !== cur.consentGen || run.settingsGen !== cur.settingsGen || run.specHash !== cur.specHash) {
    return { status: "stale", canRetry: false, retryAfter: null };
  }
  const retryable = run.retryCount < OCR_LIMITS.maxRetries;
  switch (run.status) {
    case "running": {
      const lease = run.leaseUntil.toMillis();
      if (lease > nowMs) return { status: "pending", canRetry: false, retryAfter: lease };
      return { status: "expired", canRetry: retryable, retryAfter: retryable ? nowMs : null };
    }
    case "failed":
    case "discarded":
      return { status: run.status, canRetry: retryable, retryAfter: retryable ? nowMs : null };
    case "done":
      return { status: run.outcome ?? "unreadable", canRetry: false, retryAfter: null };
  }
}

export interface SuggestResponse {
  requestId: string | null;
  runRef: string | null;
  runId: string | null;
  status: ResponseStatus;
  canRetry: boolean;
  retryAfter: number | null;
  totalCents: number | null;
  receiptDate: string | null;
  merchant: string | null;
}

export function response(requestId: string | null, key: string | null, run: OcrRunDoc | null, st: RunState): SuggestResponse {
  const withValues = (st.status === "ok" || st.status === "partial") && run?.result;
  return {
    requestId,
    runRef: key,
    runId: run?.runId ?? null,
    status: st.status,
    canRetry: st.canRetry,
    retryAfter: st.retryAfter,
    totalCents: withValues ? run!.result!.totalCents : null,
    receiptDate: withValues ? run!.result!.receiptDate : null,
    merchant: withValues ? run!.result!.merchant : null,
  };
}

/** A response without a run (limited, disabled, stale, no result). Never says whether a run exists. */
export const bare = (requestId: string | null, status: ResponseStatus, key: string | null = null): SuggestResponse => ({
  requestId,
  runRef: key,
  runId: null,
  status,
  canRetry: false,
  retryAfter: null,
  totalCents: null,
  receiptDate: null,
  merchant: null,
});
