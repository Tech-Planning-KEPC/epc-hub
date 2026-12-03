// ② 보조 판정: 거래 식별 정보 (design.md 1.17 6.8, Q56, 29차·30차 리뷰). The submit-time judgment half.
//
// - Evidence binding (before the reservation decision, inside the submit/resubmit transaction's read phase):
//     submit:   the card's runRef run (lib/txnMatch.loadRunTxnEvidence) covering the card's FULL photo set, else 모름.
//     resubmit: a card made only of new photos -> its run as above; a card that kept its ENTIRE previous photo set
//               (same receiptId, same file ids, nothing added) -> the previous round member's stored `txn`;
//               any mix of kept and new photos, a moved photo, a PDF or no run -> 모름 (null).
//     restore:  the released member's stored `txn` when its file set is unchanged (reserve.ts reads it).
// - Pair rule (judgePair) and card aggregation (aggregateCard), used by reserve.ts inside the reservation transaction
//   and by the 6.10 drafting check (ownCheck.ts).
// - Stored values are HMACs only (MemberTxn). Records (TxnMatchRecord) never carry a value or an HMAC.
import type { Transaction } from "firebase-admin/firestore";
import type { Claim } from "../shared/types";
import {
  effectiveTxnMode,
  loadRunTxnEvidence,
  readTxnSettings,
  TXN_HMAC_VERSION,
  TXN_ID_TYPES,
  TXN_KEY_VERSION,
  TXN_NORM_VERSION,
  TXN_RULE_VERSION,
  txnComparable,
  txnModeAllows,
  type TxnEvidence,
  type TxnIdType,
  type TxnMode,
  type TxnSettings,
} from "../lib/txnMatch";
import type { StatReceipt } from "../ocr/stats";
import { memberIdOf, metaKeyOf, refs } from "./keys";
import type { MemberDoc } from "./model";

/** Dedicated read budget of the ② auxiliary judgment (separate from ③ fingerprints and 6.10). */
export const TXN_BUDGET = { perCard: 20, perSubmission: 100 } as const;

/** receiptMetaKeys/{date_amount}/members/{claimId_receiptId}.txn (HMACs only; excluded from single-field indexes). */
export interface MemberTxn {
  v: typeof TXN_HMAC_VERSION;
  keyVersion: number;
  norm: typeof TXN_NORM_VERSION;
  ids: Partial<Record<TxnIdType, string>>;
  time: string | null;
  card: string | null;
}

/** Copy of stored evidence when its versions are the current ones; anything else (or a bad shape) = 모름 (null). */
export function usableTxn(t: Partial<TxnEvidence> | Partial<MemberTxn> | null | undefined): MemberTxn | null {
  if (!t || typeof t !== "object") return null;
  if (t.v !== TXN_HMAC_VERSION || t.norm !== TXN_NORM_VERSION || t.keyVersion !== TXN_KEY_VERSION) return null;
  const ids: MemberTxn["ids"] = {};
  const src = t.ids && typeof t.ids === "object" ? (t.ids as Record<string, unknown>) : {};
  for (const k of TXN_ID_TYPES) if (typeof src[k] === "string" && src[k]) ids[k] = src[k] as string;
  return {
    v: TXN_HMAC_VERSION,
    keyVersion: TXN_KEY_VERSION,
    norm: TXN_NORM_VERSION,
    ids,
    time: typeof t.time === "string" && t.time ? t.time : null,
    card: typeof t.card === "string" && t.card ? t.card : null,
  };
}

// ---------- mode ----------

export interface TxnContext {
  settings: TxnSettings;
  /** Effective mode for this claim right now (pilot scope applied with the claim's department). */
  mode: TxnMode;
}

export const TXN_OFF: TxnContext = { settings: { mode: "off", types: [], scope: null }, mode: "off" };

/** Re-read the mode right before the judgment (30th review F3). Reads settings/features in `tx`. */
export async function readTxnContext(tx: Transaction, departmentCode: string | null, nowMs = Date.now()): Promise<TxnContext> {
  const settings = await readTxnSettings(tx);
  return { settings, mode: effectiveTxnMode(settings, nowMs, departmentCode) };
}

// ---------- pair rule (txn-rule-v1) ----------

export type PairResult = "high" | "low" | "possible" | "unknown";

/**
 * One pair (6.8 항목별 비교, 판정 table):
 *   unknown : either side has no (comparable) evidence
 *   high    : same merchant (neither [상호 없음]), every common id type equal (at least one), payment time read on both
 *             and equal, card last-4 equal when both present
 *   low     : every common id type differs (at least one, no conflict) and payment time read on both and different;
 *             the card may be the same (re-purchase with the same card)
 *   possible: everything else (conflict = some common types equal and others different, only ids or only time, ...)
 * `lowAllowed`: low AND at least one common id type is in settings.txnMatchTypes (types allowed as evidence for 낮음).
 */
export function judgePair(
  a: MemberTxn | null,
  b: MemberTxn | null,
  o: { sameMerchant: boolean; allowedTypes: readonly TxnIdType[] },
): { result: PairResult; lowAllowed: boolean } {
  if (!a || !b || !txnComparable(a, b)) return { result: "unknown", lowAllowed: false };
  const common = TXN_ID_TYPES.filter((t) => !!a.ids[t] && !!b.ids[t]);
  const same = common.filter((t) => a.ids[t] === b.ids[t]);
  const diff = common.filter((t) => a.ids[t] !== b.ids[t]);
  const bothTime = !!a.time && !!b.time;
  if (common.length === 0 || (same.length > 0 && diff.length > 0)) return { result: "possible", lowAllowed: false };
  if (diff.length === 0 && bothTime && a.time === b.time && o.sameMerchant && (!a.card || !b.card || a.card === b.card)) {
    return { result: "high", lowAllowed: false };
  }
  if (same.length === 0 && bothTime && a.time !== b.time) {
    return { result: "low", lowAllowed: common.some((t) => o.allowedTypes.includes(t)) };
  }
  return { result: "possible", lowAllowed: false };
}

// ---------- card aggregation and record ----------

export type TxnResult = "high" | "possible" | "low" | "unknown";

export interface TxnCandidateRef {
  claimId: string;
  receiptId: string;
}

/**
 * claims/{id}/finance/duplicateReview.txnMatch[round][receiptId] (finance/admin only). No values, no HMACs.
 * `autoPassed`: this card was not blocked by ② because every candidate was "낮음" (mode on).
 */
export interface TxnMatchRecord {
  result: TxnResult;
  mode: TxnMode;
  rule: typeof TXN_RULE_VERSION;
  summaryVersion: number;
  expected?: number;
  compared: number;
  complete: boolean;
  partialReason?: "no_merchant" | "budget" | "count_mismatch" | "no_evidence";
  candidates: TxnCandidateRef[];
  autoPassed: boolean;
}

export interface CardPair {
  ref: TxnCandidateRef;
  result: PairResult;
  lowAllowed: boolean;
  /** The candidate is a [상호 없음] receipt. */
  none: boolean;
}

/**
 * Card result (6.8 모든 후보가 낮아야 통과):
 *   high     any pair high
 *   unknown  the card itself has no evidence, or no pair could be compared
 *   low      every pair low, candidates read completely, the card and every candidate have a merchant
 *   possible otherwise
 * autoPass = mode allows it AND low AND every pair's low rests on an allowed id type.
 */
export function aggregateCard(a: {
  mode: TxnMode;
  hasEvidence: boolean;
  noMerchant: boolean;
  complete: boolean;
  pairs: CardPair[];
}): { result: TxnResult; autoPass: boolean } {
  const { pairs } = a;
  if (pairs.some((p) => p.result === "high")) return { result: "high", autoPass: false };
  if (!a.hasEvidence || pairs.length === 0 || pairs.every((p) => p.result === "unknown")) return { result: "unknown", autoPass: false };
  const low = !a.noMerchant && a.complete && pairs.every((p) => p.result === "low" && !p.none);
  if (!low) return { result: "possible", autoPass: false };
  return { result: "low", autoPass: txnModeAllows(a.mode, "autoPass") && pairs.every((p) => p.lowAllowed) };
}

// ---------- evidence binding ----------

/** Card of a submission: its receiptId, its file refs as sent, and its 6.9.7 run input (runRef + NEW slots). */
export interface BindCard {
  receiptId: string;
  files: ({ slotId: string } | { fileId: string })[];
  stat: StatReceipt | undefined;
}

async function fromRun(tx: Transaction, draftId: string, c: BindCard): Promise<MemberTxn | null> {
  if (!c.stat || c.stat.runRef.kind !== "ok") return null;
  // The run must cover EVERY file of the card: a card with kept files cannot be covered by a run (6.8 출처).
  if (c.files.some((f) => !("slotId" in f)) || c.stat.slots.length !== c.files.length) return null;
  const r = await loadRunTxnEvidence(draftId, c.stat.runRef.ref, c.stat.slots, tx);
  return r.known ? usableTxn(r.evidence) : null;
}

/** New claim: each card's run evidence (full photo set) or 모름. Call in the transaction's read phase. */
export async function bindSubmitEvidence(tx: Transaction, draftId: string, cards: BindCard[]): Promise<Map<string, MemberTxn | null>> {
  const out = new Map<string, MemberTxn | null>();
  for (const c of cards) out.set(c.receiptId, await fromRun(tx, draftId, c));
  return out;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

/**
 * Resubmit (6.6): all-new photos -> the run; the same receipt with its ENTIRE previous photo set unchanged -> the
 * previous round member's `txn` (only when that member is this claim's, still active, same file ids); otherwise 모름.
 */
export async function bindResubmitEvidence(
  tx: Transaction,
  a: { draftId: string; claimId: string; claim: Pick<Claim, "entries">; cards: BindCard[] },
): Promise<Map<string, MemberTxn | null>> {
  const out = new Map<string, MemberTxn | null>();
  for (const c of a.cards) {
    const kept = c.files.flatMap((f) => ("fileId" in f ? [f.fileId] : []));
    if (kept.length === 0) {
      out.set(c.receiptId, await fromRun(tx, a.draftId, c));
      continue;
    }
    const prev = a.claim.entries.find((e) => e.receiptId === c.receiptId);
    if (kept.length !== c.files.length || !prev || !sameSet(kept, prev.fileIds ?? [])) {
      out.set(c.receiptId, null);
      continue;
    }
    const m = (await tx.get(refs.member(metaKeyOf(prev.receiptDate, prev.receiptAmountCents), memberIdOf(a.claimId, c.receiptId)))).data() as
      | MemberDoc
      | undefined;
    const ok = !!m && m.claimId === a.claimId && m.receiptId === c.receiptId && m.status === "active" && sameSet(m.fileIds ?? [], kept);
    out.set(c.receiptId, ok ? usableTxn(m!.txn) : null);
  }
  return out;
}

/** What the claimant / finance screen may know about a record (no refs, no values). */
export const txnDisplay = (r: Pick<TxnMatchRecord, "result" | "mode" | "autoPassed"> | null | undefined) =>
  r ? { sameReceipt: r.result === "high" && txnModeAllows(r.mode, "display"), lowPassed: r.autoPassed === true } : { sameReceipt: false, lowPassed: false };
