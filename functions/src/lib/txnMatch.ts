// 거래 식별 정보 (design.md 1.17 Q56, 6.8 "② 보조 판정", 6.9.4 지시, 6.9.5 검증). Shared by the auto-read
// (ocr/suggest.ts: extraction + storage) and the submit-time ② judgment (claimant submit/resubmit).
//
// ---------------------------------------------------------------------------------------------------------------
// CONTRACT for the judgment code
// ---------------------------------------------------------------------------------------------------------------
// Settings: settings/features (missing doc/fields = off)
//   txnMatch:      "off" | "record" | "warn" | "on"            (anything else = "off")
//   txnMatchTypes: TxnIdType[]  id types allowed as evidence for "낮음" (unknown entries dropped; default [])
//   txnMatchScope: { fromMs?: number, untilMs?: number, departmentCodes?: string[] }   (pilot scope; missing = none)
// readTxnSettings(tx?) reads them; effectiveTxnMode(settings, nowMs, departmentCode?) gives "off" outside the scope.
// The OCR side has no department (drafts carry none), so it passes `undefined` and only the time window applies;
// the judgment MUST pass the claim's departmentCode so the department part of the scope applies there.
// txnModeAllows(mode, stage):  extract/store/judge = record|warn|on, display = warn|on, autoPass = on.
//
// Stored evidence: drafts/{draftId}/ocr/{runKey}.txnServer (server-only; never in any response, log, mail, CSV, audit)
//   { v: "txn-v1", keyVersion: number, norm: "txn-norm-v1", rule: "txn-rule-v1", mode: "record"|"warn"|"on",
//     createdAt: Timestamp, ids: { approval?|reference?|transaction?|invoice?|receipt?: hmac }, time: hmac|null,
//     card: hmac|null }
//   hmac = base64url(HMAC-SHA256(TXN_MATCH_KEY, "txn-v1|" + kind + "|" + type + "|" + normalizedValue)),
//   kind/type = id/<TxnIdType>, time/payment, card/last4. Present only on runs with status "done" that were asked for
//   transaction info AND whose mode + scope still allowed storing at commit time. Present-but-empty ({ids:{}, time:
//   null, card:null}) = asked, nothing usable (also multipleReceipts). Absent = not asked/discarded = 모름.
//
// loadRunTxnEvidence(draftId, runKey, slots, tx?) returns the evidence ONLY when the run covers the card's FULL
// current photo set: run.status "done" and run.slots == `slots` exactly (same slotIds, upload paths and pinned
// generations; same rule as ocr/stats.ts runMatchesSlots used by 6.9.7). `slots` must be the receipt's complete
// current file set; a receipt that also has kept files from an earlier round (revision) cannot be covered by a run
// (runs only read this draft's upload slots) -> the caller uses the carried member value (same photo set) or 모름.
// It also checks the versions (txn-v1 / txn-norm-v1 / current TXN_KEY_VERSION). It does NOT check the current mode:
// the judgment re-reads readTxnSettings right before deciding (30th review F3) and ignores evidence unless
// txnModeAllows(effectiveMode, "judge"). txnComparable(a, b) says whether two stored values may be compared at all.
//
// Key: Secret Manager TXN_MATCH_KEY (declared only on the functions that hash: suggestReceiptFields here; submit /
// resubmit must add TXN_MATCH_KEY to their own `secrets`). Firebase binds a deploy to one secret version and does not
// expose its number at runtime, so the version is the code constant TXN_KEY_VERSION: rotating the key = add a new
// secret version AND bump TXN_KEY_VERSION in the same deploy (older values then compare as 모름).
// ---------------------------------------------------------------------------------------------------------------
import { createHmac } from "node:crypto";
import type { DocumentReference, Timestamp, Transaction } from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
import { db } from "./firebase";
import { runRef as ocrRunRef, type OcrRunDoc, type PinnedSlot } from "../ocr/model";
import { RUN_REF_RE } from "../ocr/constants";
import { runMatchesSlots } from "../ocr/stats";

export const TXN_MATCH_KEY = defineSecret("TXN_MATCH_KEY");
/** Version of the TXN_MATCH_KEY secret this code hashes with (bump together with a new secret version). */
export const TXN_KEY_VERSION = 1;
export const TXN_HMAC_VERSION = "txn-v1" as const;
export const TXN_NORM_VERSION = "txn-norm-v1" as const;
export const TXN_RULE_VERSION = "txn-rule-v1" as const;

export const TXN_ID_TYPES = ["approval", "reference", "transaction", "invoice", "receipt"] as const;
export type TxnIdType = (typeof TXN_ID_TYPES)[number];
export const TXN_MODES = ["off", "record", "warn", "on"] as const;
export type TxnMode = (typeof TXN_MODES)[number];
export type TxnStage = "extract" | "store" | "judge" | "display" | "autoPass";
export const TXN_CARD_BASES = ["masked", "labeled"] as const;

// ---------- settings ----------

export interface TxnScope {
  fromMs?: number;
  untilMs?: number;
  departmentCodes?: string[];
}

export interface TxnSettings {
  mode: TxnMode;
  types: TxnIdType[];
  scope: TxnScope | null;
}

export const TXN_SETTINGS_DEFAULTS: TxnSettings = { mode: "off", types: [], scope: null };

const featuresDoc = () => db.doc("settings/features");

const isIdType = (t: unknown): t is TxnIdType => typeof t === "string" && (TXN_ID_TYPES as readonly string[]).includes(t);

export function parseTxnSettings(d: Record<string, unknown> | undefined): TxnSettings {
  if (!d) return { ...TXN_SETTINGS_DEFAULTS };
  const mode = (TXN_MODES as readonly unknown[]).includes(d.txnMatch) ? (d.txnMatch as TxnMode) : "off";
  const types = Array.isArray(d.txnMatchTypes) ? [...new Set(d.txnMatchTypes.filter(isIdType))] : [];
  let scope: TxnScope | null = null;
  const s = d.txnMatchScope;
  if (s && typeof s === "object" && !Array.isArray(s)) {
    const o = s as Record<string, unknown>;
    scope = {};
    if (typeof o.fromMs === "number" && Number.isFinite(o.fromMs)) scope.fromMs = o.fromMs;
    if (typeof o.untilMs === "number" && Number.isFinite(o.untilMs)) scope.untilMs = o.untilMs;
    if (Array.isArray(o.departmentCodes)) scope.departmentCodes = o.departmentCodes.filter((c): c is string => typeof c === "string");
  }
  return { mode, types, scope };
}

/** Read settings/features (in a transaction when given; reads only). Any read problem = off. */
export async function readTxnSettings(tx?: Transaction): Promise<TxnSettings> {
  const snap = tx ? await tx.get(featuresDoc()) : await featuresDoc().get();
  return parseTxnSettings(snap.data());
}

/**
 * Pilot scope. `departmentCode` undefined = not known at this point (OCR: drafts have no department) -> only the time
 * window applies. A string (or null = no department) is checked against departmentCodes when that list is set.
 */
export function txnInScope(scope: TxnScope | null, nowMs: number, departmentCode?: string | null): boolean {
  if (!scope) return true;
  if (scope.fromMs !== undefined && nowMs < scope.fromMs) return false;
  if (scope.untilMs !== undefined && nowMs >= scope.untilMs) return false;
  if (departmentCode !== undefined && scope.departmentCodes && scope.departmentCodes.length > 0) {
    if (departmentCode === null || !scope.departmentCodes.includes(departmentCode)) return false;
  }
  return true;
}

/** The mode that applies now (outside the pilot scope = off). */
export function effectiveTxnMode(s: TxnSettings, nowMs: number, departmentCode?: string | null): TxnMode {
  return s.mode !== "off" && txnInScope(s.scope, nowMs, departmentCode) ? s.mode : "off";
}

/**
 * Stage table (6.8 단계 적용):
 *   extract (ask the model) / store (HMAC on the run) / judge (compute + record internally): record, warn, on
 *   display ("매우 높음" badge/wording): warn, on
 *   autoPass ("낮음" passes ②): on
 */
export function txnModeAllows(mode: TxnMode, stage: TxnStage): boolean {
  switch (stage) {
    case "extract":
    case "store":
    case "judge":
      return mode === "record" || mode === "warn" || mode === "on";
    case "display":
      return mode === "warn" || mode === "on";
    case "autoPass":
      return mode === "on";
  }
}

// ---------- validation + normalization (6.9.5, txn-norm-v1) ----------

/** Raw transaction fields of the model answer (untrusted; any shape). */
export interface TxnRaw {
  transactionIds?: unknown;
  paymentTime?: unknown;
  cardLast4?: unknown;
  cardLast4Basis?: unknown;
}

/** Normalized plain values. Memory only: hashed at once, never stored, returned or logged. */
export interface TxnPlain {
  ids: Partial<Record<TxnIdType, string>>;
  time: string | null;
  card: string | null;
}

export const emptyTxnPlain = (): TxnPlain => ({ ids: {}, time: null, card: null });

/** A 13..19 digit run (spaces/dashes inside the run ignored) = possible full card number. */
export function hasCardNumberRun(s: string): boolean {
  const runs = s.replace(/[\s-]/g, "").match(/\d+/g) ?? [];
  return runs.some((r) => r.length >= 13 && r.length <= 19);
}

/** Phone shapes: country code, (555) 123-4567, 555-123-4567, 555.123.4567, 02-123-4567, 1-800-555-1234. */
const PHONE_RES = [
  /^\s*\+\s?\d/,
  /\(\d{2,4}\)\s?\d{3,4}[\s.-]?\d{4}(?!\d)/,
  /(^|[^\d])(1[\s.-])?\d{2,4}[\s.-]\d{3,4}[\s.-]\d{4}(?!\d)/,
];
/** US ZIP / ZIP+4, optionally after a state code. */
const POSTAL_RE = /^\s*([A-Za-z]{2}\s+)?\d{5}(-\d{4})?\s*$/;
/** Masked digits (card-like): never an id. */
const MASK_RE = /[*•●]|[Xx]{4,}/;

/** One id value: original-format checks, then upper-case A-Z0-9 only, 4..32 chars with a digit. null = drop. */
export function normalizeTxnId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.normalize("NFKC");
  if (s.length > 64) return null;
  if (hasCardNumberRun(s)) return null;
  if (PHONE_RES.some((re) => re.test(s))) return null;
  if (POSTAL_RE.test(s)) return null;
  if (MASK_RE.test(s)) return null;
  const n = s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (n.length < 4 || n.length > 32 || !/\d/.test(n)) return null;
  return n;
}

export function normalizeTxnTime(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}

/**
 * Validate and normalize the transaction fields of ONE model answer (6.9.5 rows 여러 영수증, 거래 번호, 결제 시각,
 * 카드 끝 4자리). `otherStrings`: the answer's other string fields, scanned for a full card number too.
 *   multipleReceipts -> everything empty
 *   ids  : typed keys only; per value drop phone / postal / masked / card-number-run shapes; A-Z0-9, 4..32, a digit
 *   time : HH:MM, 00:00..23:59
 *   card : exactly 4 digits with basis "masked"|"labeled"; any 13..19 digit run anywhere in the answer -> no card value
 */
export function normalizeTxn(raw: TxnRaw | null | undefined, o: { multipleReceipts: boolean; otherStrings?: unknown[] }): TxnPlain {
  const out = emptyTxnPlain();
  if (!raw || o.multipleReceipts) return out;
  const ids = raw.transactionIds && typeof raw.transactionIds === "object" && !Array.isArray(raw.transactionIds) ? (raw.transactionIds as Record<string, unknown>) : {};
  const strings: string[] = [];
  for (const t of TXN_ID_TYPES) {
    const v = ids[t];
    if (typeof v === "string") strings.push(v);
    const n = normalizeTxnId(v);
    if (n) out.ids[t] = n;
  }
  for (const v of [raw.paymentTime, raw.cardLast4, raw.cardLast4Basis, ...(o.otherStrings ?? [])]) if (typeof v === "string") strings.push(v);
  out.time = normalizeTxnTime(raw.paymentTime);
  const cardSuspect = strings.some(hasCardNumberRun);
  const basisOk = typeof raw.cardLast4Basis === "string" && (TXN_CARD_BASES as readonly string[]).includes(raw.cardLast4Basis);
  if (!cardSuspect && basisOk && typeof raw.cardLast4 === "string" && /^\d{4}$/.test(raw.cardLast4.trim())) out.card = raw.cardLast4.trim();
  return out;
}

// ---------- HMAC ----------

export type TxnKind = "id" | "time" | "card";

/** HMAC(key, "txn-v1|" + kind + "|" + type + "|" + value), base64url. */
export function hmacTxn(key: string | Buffer, kind: TxnKind, type: string, value: string): string {
  return createHmac("sha256", key).update(`${TXN_HMAC_VERSION}|${kind}|${type}|${value}`).digest("base64url");
}

/** The current key (null = not configured: nothing is asked or stored). */
export function txnKey(): string | null {
  let v: string | undefined;
  try {
    v = process.env.TXN_MATCH_KEY ?? TXN_MATCH_KEY.value();
  } catch {
    v = undefined;
  }
  return v && v.trim().length >= 16 ? v.trim() : null;
}

/** HMACs of normalized values (what may leave memory). */
export interface TxnHashed {
  keyVersion: number;
  ids: Partial<Record<TxnIdType, string>>;
  time: string | null;
  card: string | null;
}

export function hashTxn(p: TxnPlain, key: string, keyVersion = TXN_KEY_VERSION): TxnHashed {
  const ids: TxnHashed["ids"] = {};
  for (const t of TXN_ID_TYPES) {
    const v = p.ids[t];
    if (v) ids[t] = hmacTxn(key, "id", t, v);
  }
  return {
    keyVersion,
    ids,
    time: p.time ? hmacTxn(key, "time", "payment", p.time) : null,
    card: p.card ? hmacTxn(key, "card", "last4", p.card) : null,
  };
}

// ---------- stored shape and loading ----------

/** What the judgment compares (no raw values). */
export interface TxnEvidence {
  v: typeof TXN_HMAC_VERSION;
  keyVersion: number;
  norm: typeof TXN_NORM_VERSION;
  rule: typeof TXN_RULE_VERSION;
  /** Mode when the value was stored (record/warn/on). */
  mode: Exclude<TxnMode, "off">;
  ids: Partial<Record<TxnIdType, string>>;
  time: string | null;
  card: string | null;
}

/** drafts/{draftId}/ocr/{runKey}.txnServer (server-only field). */
export interface TxnServerDoc extends TxnEvidence {
  createdAt: Timestamp;
}

export function txnServerDoc(h: TxnHashed, mode: Exclude<TxnMode, "off">, createdAt: Timestamp): TxnServerDoc {
  return { v: TXN_HMAC_VERSION, keyVersion: h.keyVersion, norm: TXN_NORM_VERSION, rule: TXN_RULE_VERSION, mode, createdAt, ids: { ...h.ids }, time: h.time, card: h.card };
}

/** Same hash/key/normalization versions: only then may two values be compared (otherwise 모름). */
export function txnComparable(a: Pick<TxnEvidence, "v" | "keyVersion" | "norm">, b: Pick<TxnEvidence, "v" | "keyVersion" | "norm">): boolean {
  return a.v === b.v && a.norm === b.norm && a.keyVersion === b.keyVersion;
}

export type RunTxnResult =
  | { known: true; evidence: TxnEvidence }
  | { known: false; reason: "bad_ref" | "no_run" | "not_done" | "slots_mismatch" | "not_recorded" | "version" };

/** The run's pinned slots are exactly `slots` (slotId -> path#generation): the 6.9.7 rule of ocr/stats.ts. */
export const runCoversSlots = (run: Pick<OcrRunDoc, "slots">, slots: Pick<PinnedSlot, "slotId" | "path" | "generation">[]) => runMatchesSlots(run, slots);

/** Pure part of loadRunTxnEvidence (exported for tests). */
export function runTxnEvidence(run: OcrRunDoc | undefined, slots: Pick<PinnedSlot, "slotId" | "path" | "generation">[]): RunTxnResult {
  if (!run) return { known: false, reason: "no_run" };
  if (run.status !== "done") return { known: false, reason: "not_done" };
  if (!runCoversSlots(run, slots)) return { known: false, reason: "slots_mismatch" };
  const t = run.txnServer;
  if (!t) return { known: false, reason: "not_recorded" };
  if (t.v !== TXN_HMAC_VERSION || t.norm !== TXN_NORM_VERSION || t.keyVersion !== TXN_KEY_VERSION) return { known: false, reason: "version" };
  return { known: true, evidence: { v: t.v, keyVersion: t.keyVersion, norm: t.norm, rule: t.rule, mode: t.mode, ids: { ...t.ids }, time: t.time ?? null, card: t.card ?? null } };
}

/**
 * Evidence of one card from its auto-read run (6.8 "출처"). `runKey` is the card's runRef as the screen sent it
 * (checked here); `slots` the card's complete current photo set with pinned generations. Reads one document (in `tx`
 * when given: call in the transaction's read phase).
 */
export async function loadRunTxnEvidence(
  draftId: string,
  runKey: string | null | undefined,
  slots: Pick<PinnedSlot, "slotId" | "path" | "generation">[],
  tx?: Transaction,
): Promise<RunTxnResult> {
  if (typeof runKey !== "string" || !RUN_REF_RE.test(runKey)) return { known: false, reason: "bad_ref" };
  const ref = ocrRunRef(draftId, runKey) as DocumentReference<OcrRunDoc>;
  const snap = tx ? await tx.get(ref) : await ref.get();
  return runTxnEvidence(snap.data(), slots);
}
