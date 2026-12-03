// CONTRACT (owner: duplicates module). Used by claimant submitClaim / resubmitClaim / cancelClaim and by
// workflow adminRestoreCancelledClaim. Implements design 6.8 ① same file and ② same info checks plus
// reservation documents (receiptFileHashes, receiptMetaKeys + members). Pattern: prepare* = reads, commit() = writes.
import type { Transaction } from "firebase-admin/firestore";
import type { Claim } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { MERCHANT_KEY_LIMIT, memberIdOf, merchantCountKey, metaKeyOf, refs } from "./keys";
import type { FileHashDoc, LedgerDoc, LedgerMember, MemberDoc, SummaryDoc } from "./model";
import { findInClaimConflicts, hasException, sameInfo } from "./inClaim";
import { txnModeAllows, TXN_RULE_VERSION } from "../lib/txnMatch";
import {
  aggregateCard,
  readTxnContext,
  TXN_BUDGET,
  TXN_OFF,
  usableTxn,
  judgePair,
  type CardPair,
  type MemberTxn,
  type TxnContext,
  type TxnMatchRecord,
} from "./txnJudge";

export { checkFinanceApprovable } from "./approvable";

export interface ReceiptForReservation {
  receiptId: string;
  receiptDate: string; // YYYY-MM-DD
  /** Normalized merchant key from shared/merchant.normalizeMerchant, or null for [상호 없음]. */
  merchantKey: string | null;
  receiptAmountCents: number;
  files: { fileId: string; originalSha256: string }[];
  /** Claimant's "다른 영수증입니다" reason (>= 10 chars) or null. */
  exceptionReason: string | null;
}

export type ConflictKind =
  | "same_file" // ① another claim already has this original file hash — no exception possible
  | "same_file_in_claim" // ① two cards of this claim share a file
  | "same_info" // ② same date+amount and merchant match/none in another claim — exception possible
  | "same_info_in_claim"; // ② two cards of this claim have the same info and not every one has an exception

export interface ReservationConflict {
  receiptId: string;
  kind: ConflictKind;
  /**
   * 1.17 ② 보조 판정 "매우 높음" (only on same_info / same_info_in_claim, only when the mode allows display):
   * the card notice says "같은 영수증으로 보입니다". Never carries another claim's information.
   */
  sameReceipt?: true;
}

/** Transaction evidence for the ② auxiliary judgment (1.17). Absent = mode off (no judgment, nothing stored). */
export interface ReservationTxn {
  ctx: TxnContext;
  /** receiptId -> the card's evidence (null / missing = 모름). */
  evidence: Map<string, MemberTxn | null>;
}

export interface ReservationPrep {
  ok: boolean;
  conflicts: ReservationConflict[];
  /** Warnings to store on the claim (exception requests, no-merchant) — shown to approvers without other-claim info. */
  warnings: Claim["duplicateWarnings"];
  /** 1.17 ② 보조 판정 records of the cards that ② matched (only when the mode allows "judge"). */
  txnMatch: Record<string, TxnMatchRecord>;
  /** Writes reservations (only call when ok). Net change vs the claim's previous active members (resubmit). */
  commit(tx: Transaction): void;
}

const EMPTY_SUMMARY: SummaryDoc = { activeCount: 0, merchantCounts: {}, version: 0, overflow: false };
const NO_MERCHANT_WARNING = "상호 없음: 날짜·금액만 일치하는 약한 근거";

interface NewMember extends LedgerMember {
  receipt: ReceiptForReservation;
}

/**
 * mode "submit": new claim. "resubmit": diff against this claim's current reservations (own members excluded
 * from conflict counting). "restore": re-register everything after cancel; any conflict => restore impossible.
 */
export async function prepareReservations(
  tx: Transaction,
  args: {
    claimId: string;
    round: number;
    receipts: ReceiptForReservation[];
    mode: "submit" | "resubmit" | "restore";
    /**
     * Server-verified claimant email key written on every member (6.10). When omitted (restore from the workflow
     * module), it is read from the claim document in this transaction.
     */
    claimantEmailKey?: string;
    /**
     * 1.17 ② 보조 판정: mode (re-read right before this call) and each card's bound evidence. Submit/resubmit pass
     * it; restore leaves it out and the mode + carried member evidence are read here (claim's department).
     */
    txn?: ReservationTxn;
  },
): Promise<ReservationPrep> {
  const { claimId, round, receipts, mode } = args;

  // ---- reads (all before any write) ----
  let claimantEmailKey = args.claimantEmailKey ?? null;
  let claimDoc: Claim | undefined;
  if (!claimantEmailKey || (mode === "restore" && !args.txn)) {
    claimDoc = (await tx.get(refs.claim(claimId))).data() as Claim | undefined;
    claimantEmailKey = claimantEmailKey ?? claimDoc?.claimantEmailKey ?? null;
  }
  let txn: ReservationTxn = args.txn ?? { ctx: TXN_OFF, evidence: new Map() };
  if (mode === "restore" && !args.txn) txn = await restoreTxn(tx, claimId, claimDoc, receipts);
  const judge = txnModeAllows(txn.ctx.mode, "judge");
  const ledgerSnap = await tx.get(refs.ledger(claimId));
  const ledger = ledgerSnap.data() as LedgerDoc | undefined;
  // Own records still held (resubmit). They never count as conflicts and are replaced by the new set.
  const own = ledger && ledger.status === "active" ? ledger : null;
  const ownMembers = own?.members ?? [];
  const ownFiles = own?.files ?? [];

  const newMembers: NewMember[] = receipts.map((r) => ({
    metaKey: metaKeyOf(r.receiptDate, r.receiptAmountCents),
    receiptId: r.receiptId,
    merchantKey: merchantCountKey(r.merchantKey),
    receipt: r,
  }));

  const shas = unique([...receipts.flatMap((r) => r.files.map((f) => f.originalSha256)), ...ownFiles.map((f) => f.sha)]);
  const metaKeys = unique([...newMembers.map((m) => m.metaKey), ...ownMembers.map((m) => m.metaKey)]);
  const [hashSnaps, summarySnaps] = await Promise.all([
    Promise.all(shas.map((s) => tx.get(refs.fileHash(s)))),
    Promise.all(metaKeys.map((k) => tx.get(refs.summary(k)))),
  ]);
  const hashDocs = new Map(shas.map((s, i) => [s, hashSnaps[i].data() as FileHashDoc | undefined]));
  const summaries = new Map(metaKeys.map((k, i) => [k, (summarySnaps[i].data() as SummaryDoc | undefined) ?? null]));

  const ownInKey = (key: string, countKey?: string) =>
    ownMembers.filter((m) => m.metaKey === key && (countKey === undefined || m.merchantKey === countKey)).length;

  // Overflow summaries: query members for merchant receipts (index: status + merchantKey), own claim excluded.
  const overflowHits = new Map<string, boolean>();
  for (const m of newMembers) {
    const s = summaries.get(m.metaKey);
    if (!s?.overflow || m.merchantKey === "none" || hasException(m.receipt)) continue;
    const cacheKey = `${m.metaKey}|${m.merchantKey}`;
    if (overflowHits.has(cacheKey)) continue;
    const q = refs
      .members(m.metaKey)
      .where("status", "==", "active")
      .where("merchantKey", "in", [m.merchantKey, "none"])
      .limit(ownInKey(m.metaKey) + 1);
    const snap = await tx.get(q);
    overflowHits.set(cacheKey, snap.docs.some((d) => (d.data() as MemberDoc).claimId !== claimId));
  }

  // ---- 1.17 ② 보조 판정 reads (dedicated budget; only when the mode allows judging) ----
  const txnRecords: Record<string, TxnMatchRecord> = {};
  const autoPassed = new Set<string>();
  const sameReceipt = new Set<string>();
  if (judge) {
    const ext = new Map<string, ExternalRead>();
    let left: number = TXN_BUDGET.perSubmission;
    for (const m of newMembers) {
      const r = m.receipt;
      const s = summaries.get(m.metaKey) ?? null;
      const peers = receipts.filter((b) => b.receiptId !== r.receiptId && sameInfo(r, b));
      // Is there an external ② candidate? (same rule as the judgement below; overflow without a query = maybe)
      let extHit: boolean | "maybe" = false;
      if (s) {
        if (m.merchantKey === "none") extHit = s.activeCount - ownInKey(m.metaKey) > 0;
        else if (s.overflow) extHit = overflowHits.has(`${m.metaKey}|${m.merchantKey}`) ? overflowHits.get(`${m.metaKey}|${m.merchantKey}`)! : "maybe";
        else extHit = (s.merchantCounts[m.merchantKey] ?? 0) - ownInKey(m.metaKey, m.merchantKey) + (s.merchantCounts.none ?? 0) - ownInKey(m.metaKey, "none") > 0;
      }
      if (extHit === false && peers.length === 0) continue;
      const peerRefs = peers.map((b) => ({ claimId, receiptId: b.receiptId }));
      const base = { mode: txn.ctx.mode, rule: TXN_RULE_VERSION, summaryVersion: s?.version ?? 0 } as const;
      if (m.merchantKey === "none") {
        // [상호 없음]: never "매우 높음", and not an auto-pass target in the first `on` (6.8). No reads.
        txnRecords[r.receiptId] = { ...base, result: txn.evidence.get(r.receiptId) ? "possible" : "unknown", compared: 0, complete: false, partialReason: "no_merchant", candidates: peerRefs, autoPassed: false };
        continue;
      }
      let read: ExternalRead = { others: [], complete: true };
      if (extHit !== false) {
        const cacheKey = `${m.metaKey}|${m.merchantKey}`;
        let got = ext.get(cacheKey);
        if (!got) {
          const ownBoth = ownInKey(m.metaKey, m.merchantKey) + ownInKey(m.metaKey, "none");
          got = await readExternal(tx, { claimId, metaKey: m.metaKey, merchantKey: m.merchantKey, summary: s!, ownBoth, left });
          left -= got.charged ?? 0;
          ext.set(cacheKey, got);
        }
        read = got;
        // Overflow exception card whose query found no other candidate: ② never matched, nothing to record.
        if (extHit === "maybe" && read.complete && !read.others.length && !peers.length) continue;
      }
      const ev = txn.evidence.get(r.receiptId) ?? null;
      const opts = { allowedTypes: txn.ctx.settings.types };
      const pairs: CardPair[] = [
        ...read.others.map((o) => ({
          ref: { claimId: o.m.claimId, receiptId: o.m.receiptId },
          none: o.m.merchantKey === "none",
          ...judgePair(ev, usableTxn(o.m.txn), { ...opts, sameMerchant: o.m.merchantKey === m.merchantKey }),
        })),
        ...peers.map((b) => ({
          ref: { claimId, receiptId: b.receiptId },
          none: b.merchantKey === null,
          ...judgePair(ev, txn.evidence.get(b.receiptId) ?? null, { ...opts, sameMerchant: b.merchantKey !== null && b.merchantKey === r.merchantKey }),
        })),
      ];
      const agg = aggregateCard({ mode: txn.ctx.mode, hasEvidence: !!ev, noMerchant: false, complete: read.complete, pairs });
      const rec: TxnMatchRecord = {
        ...base,
        result: agg.result,
        compared: pairs.length,
        complete: read.complete,
        candidates: pairs.map((p) => p.ref),
        autoPassed: agg.autoPass && !hasException(r),
      };
      if (read.expected !== undefined) rec.expected = read.expected;
      if (read.reason) rec.partialReason = read.reason;
      else if (!ev) rec.partialReason = "no_evidence";
      txnRecords[r.receiptId] = rec;
      if (rec.autoPassed) autoPassed.add(r.receiptId);
      if (agg.result === "high" && txnModeAllows(txn.ctx.mode, "display")) sameReceipt.add(r.receiptId);
    }
  }

  // ---- judgement ----
  const conflicts: ReservationConflict[] = [...findInClaimConflicts(receipts)];
  for (const r of receipts) {
    if (r.files.some((f) => {
      const h = hashDocs.get(f.originalSha256);
      return !!h && h.status === "active" && h.claimId !== claimId;
    })) conflicts.push({ receiptId: r.receiptId, kind: "same_file" });
  }
  for (const m of newMembers) {
    if (hasException(m.receipt)) continue; // passes; registered as an exception member
    const s = summaries.get(m.metaKey);
    if (!s) continue;
    let hit: boolean;
    if (m.merchantKey === "none") {
      hit = s.activeCount - ownInKey(m.metaKey) > 0;
    } else if (s.overflow) {
      hit = overflowHits.get(`${m.metaKey}|${m.merchantKey}`) ?? false;
    } else {
      const same = (s.merchantCounts[m.merchantKey] ?? 0) - ownInKey(m.metaKey, m.merchantKey);
      const none = (s.merchantCounts.none ?? 0) - ownInKey(m.metaKey, "none");
      hit = same + none > 0;
    }
    if (hit) conflicts.push({ receiptId: m.receiptId, kind: "same_info" });
  }
  const isInfo = (c: ReservationConflict) => c.kind === "same_info" || c.kind === "same_info_in_claim";
  // 1.17: every candidate "낮음" (mode on, allowed types, all read) -> ② does not block this card. ① always blocks.
  const dedup = uniqueBy(conflicts, (c) => `${c.receiptId}|${c.kind}`)
    .filter((c) => !(isInfo(c) && autoPassed.has(c.receiptId)))
    .map((c) => (isInfo(c) && sameReceipt.has(c.receiptId) ? { ...c, sameReceipt: true as const } : c));

  const warnings: Claim["duplicateWarnings"] = [];
  for (const r of receipts) {
    if (hasException(r)) warnings.push({ receiptId: r.receiptId, kind: "override", reason: r.exceptionReason!.trim() });
    if (r.merchantKey === null) warnings.push({ receiptId: r.receiptId, kind: "no_merchant", reason: NO_MERCHANT_WARNING });
  }

  const commit = (wtx: Transaction) => {
    if (dedup.length) throw new Error("prepareReservations.commit called with conflicts");
    const now = Timestamp.now();

    // ① file hashes: new set active, own files no longer used released.
    const newFiles = receipts.flatMap((r) => r.files.map((f) => ({ sha: f.originalSha256, receiptId: r.receiptId, fileId: f.fileId })));
    const newShas = new Set(newFiles.map((f) => f.sha));
    for (const f of newFiles) {
      const doc: FileHashDoc = { claimId, receiptId: f.receiptId, fileId: f.fileId, status: "active", round, updatedAt: now };
      wtx.set(refs.fileHash(f.sha), doc);
    }
    for (const f of ownFiles) {
      if (newShas.has(f.sha)) continue;
      const h = hashDocs.get(f.sha);
      if (h && h.claimId === claimId && h.status === "active") wtx.set(refs.fileHash(f.sha), { status: "released", updatedAt: now }, { merge: true });
    }

    // ② members + summaries (net change per key, one write per summary).
    const newIds = new Set(newMembers.map((m) => `${m.metaKey}/${m.receiptId}`));
    for (const m of ownMembers) {
      if (newIds.has(`${m.metaKey}/${m.receiptId}`)) continue;
      wtx.set(refs.member(m.metaKey, memberIdOf(claimId, m.receiptId)), { status: "released", releasedAt: now }, { merge: true });
    }
    for (const m of newMembers) {
      const r = m.receipt;
      const doc: MemberDoc = {
        kind: "meta",
        claimId,
        receiptId: r.receiptId,
        receiptDate: r.receiptDate,
        amountCents: r.receiptAmountCents,
        merchantNorm: r.merchantKey ?? "NONE",
        merchantKey: m.merchantKey,
        status: "active",
        exception: hasException(r),
        round,
        fileIds: r.files.map((f) => f.fileId),
        ...(claimantEmailKey ? { claimantEmailKey } : {}),
        // 1.17: HMACs of this card's photo set, stored only while the mode allows it (off = nothing stored).
        txn: txnModeAllows(txn.ctx.mode, "store") ? (txn.evidence.get(r.receiptId) ?? null) : null,
        registeredAt: now,
        releasedAt: null,
      };
      wtx.set(refs.member(m.metaKey, memberIdOf(claimId, r.receiptId)), doc);
    }
    // Every touched key bumps version: membership changed, or (resubmit/restore) the member's evidence/round changed.
    for (const key of metaKeys) {
      writeSummary(wtx, key, summaries.get(key) ?? null, ownMembers.filter((m) => m.metaKey === key), newMembers.filter((m) => m.metaKey === key), now);
    }

    const ledgerDoc: LedgerDoc = {
      claimId,
      status: "active",
      round,
      files: newFiles,
      members: newMembers.map(({ metaKey, receiptId, merchantKey }) => ({ metaKey, receiptId, merchantKey })),
      updatedAt: now,
    };
    wtx.set(refs.ledger(claimId), ledgerDoc);
    // 1.17 ② 보조 판정 records of this round (finance-only doc). A restore re-judges the same round: replaced whole.
    if (Object.keys(txnRecords).length || (mode === "restore" && judge)) {
      wtx.set(refs.review(claimId), { claimId, txnMatch: { [String(round)]: txnRecords } }, { mergeFields: ["claimId", `txnMatch.${round}`] });
    }
    // Fingerprint members: resubmit is handled by the new round's scan job; restore needs reactivation.
    if (mode === "restore") wtx.create(db.collection("scanJobs").doc(), syncJob(claimId, now));
  };

  return { ok: dedup.length === 0, conflicts: dedup, warnings, txnMatch: txnRecords, commit };
}

interface ExternalRead {
  others: { id: string; m: MemberDoc }[];
  complete: boolean;
  expected?: number;
  reason?: "budget" | "count_mismatch";
  charged?: number;
}

/**
 * External ② candidates of one date_amount + merchant (6.8 "모든 후보", 30차 F2), in the reservation transaction:
 *   not overflow: expected = merchantCounts[merchant] + merchantCounts[none] - own active members of those keys;
 *                 read up to expected + own + 1 and call it complete only when the others read == expected.
 *   overflow:     read up to budget + own + 1 with the merchant condition; complete only when it ended in the budget.
 * Over the per-card (20) or remaining per-submission (100) budget: no read, incomplete ("budget").
 */
async function readExternal(
  tx: Transaction,
  a: { claimId: string; metaKey: string; merchantKey: string; summary: SummaryDoc; ownBoth: number; left: number },
): Promise<ExternalRead> {
  const s = a.summary;
  let expected: number | undefined;
  let limit: number;
  if (!s.overflow) {
    expected = (s.merchantCounts[a.merchantKey] ?? 0) + (s.merchantCounts.none ?? 0) - a.ownBoth;
    if (expected <= 0) return { others: [], complete: expected === 0, expected: Math.max(0, expected), ...(expected < 0 ? { reason: "count_mismatch" as const } : {}) };
    if (expected > TXN_BUDGET.perCard) return { others: [], complete: false, expected, reason: "budget" };
    limit = expected + a.ownBoth + 1;
  } else {
    limit = TXN_BUDGET.perCard + a.ownBoth + 1;
  }
  if (limit > a.left) return { others: [], complete: false, ...(expected !== undefined ? { expected } : {}), reason: "budget" };
  const snap = await tx.get(
    refs.members(a.metaKey).where("status", "==", "active").where("merchantKey", "in", [a.merchantKey, "none"]).limit(limit),
  );
  const others = snap.docs
    .map((d) => ({ id: d.id, m: d.data() as MemberDoc }))
    .filter((x) => x.m.claimId !== a.claimId && x.m.status === "active" && (x.m.merchantKey === a.merchantKey || x.m.merchantKey === "none"));
  const ended = snap.size < limit;
  if (expected !== undefined) {
    const complete = ended && others.length === expected;
    return { others: others.slice(0, TXN_BUDGET.perCard), complete, expected, ...(complete ? {} : { reason: "count_mismatch" as const }), charged: snap.size };
  }
  const complete = ended && others.length <= TXN_BUDGET.perCard;
  return { others: others.slice(0, TXN_BUDGET.perCard), complete, ...(complete ? {} : { reason: "budget" as const }), charged: snap.size };
}

/**
 * Restore (취소 복구 때도 다시 판정): mode with the claim's department, and each receipt's released member `txn` when
 * that member still describes the same file set.
 */
async function restoreTxn(tx: Transaction, claimId: string, claim: Claim | undefined, receipts: ReceiptForReservation[]): Promise<ReservationTxn> {
  const ctx = await readTxnContext(tx, claim?.departmentCode ?? null);
  const evidence = new Map<string, MemberTxn | null>();
  if (!txnModeAllows(ctx.mode, "judge") || !receipts.length) return { ctx, evidence };
  const snaps = await tx.getAll(...receipts.map((r) => refs.member(metaKeyOf(r.receiptDate, r.receiptAmountCents), memberIdOf(claimId, r.receiptId))));
  receipts.forEach((r, i) => {
    const m = snaps[i].data() as MemberDoc | undefined;
    const ids = r.files.map((f) => f.fileId);
    const same = !!m && m.claimId === claimId && (m.fileIds ?? []).length === ids.length && ids.every((f) => m.fileIds.includes(f));
    evidence.set(r.receiptId, same ? usableTxn(m!.txn) : null);
  });
  return { ctx, evidence };
}

/** Release every reservation owned by this claim (cancel). Also marks fingerprint members released. */
export async function prepareRelease(tx: Transaction, args: { claimId: string }): Promise<{ commit(tx: Transaction): void }> {
  const { claimId } = args;
  const ledger = (await tx.get(refs.ledger(claimId))).data() as LedgerDoc | undefined;
  if (!ledger || ledger.status !== "active") return { commit: () => {} };
  const shas = unique(ledger.files.map((f) => f.sha));
  const keys = unique(ledger.members.map((m) => m.metaKey));
  const [hashSnaps, sumSnaps] = await Promise.all([
    Promise.all(shas.map((s) => tx.get(refs.fileHash(s)))),
    Promise.all(keys.map((k) => tx.get(refs.summary(k)))),
  ]);
  return {
    commit(wtx: Transaction) {
      const now = Timestamp.now();
      shas.forEach((sha, i) => {
        const h = hashSnaps[i].data() as FileHashDoc | undefined;
        // Only release what this claim owns (6.8 해제할 때는 ... 해제하려는 청구의 것인지 확인).
        if (h && h.claimId === claimId && h.status === "active") wtx.set(refs.fileHash(sha), { status: "released", updatedAt: now }, { merge: true });
      });
      for (const m of ledger.members) {
        wtx.set(refs.member(m.metaKey, memberIdOf(claimId, m.receiptId)), { status: "released", releasedAt: now }, { merge: true });
      }
      keys.forEach((key, i) => {
        writeSummary(wtx, key, (sumSnaps[i].data() as SummaryDoc | undefined) ?? null, ledger.members.filter((m) => m.metaKey === key), [], now);
      });
      wtx.set(refs.ledger(claimId), { status: "released", updatedAt: now }, { merge: true });
      wtx.create(db.collection("scanJobs").doc(), syncJob(claimId, now));
    },
  };
}

/** Apply the net change of one claim's members to a summary doc (6.8 순변화 계산) and bump its version. */
function writeSummary(tx: Transaction, key: string, current: SummaryDoc | null, removed: LedgerMember[], added: LedgerMember[], now: Timestamp) {
  const s = current ?? EMPTY_SUMMARY;
  const activeCount = Math.max(0, s.activeCount - removed.length + added.length);
  let overflow = s.overflow;
  let counts: Record<string, number> = {};
  if (!overflow) {
    counts = { ...s.merchantCounts };
    for (const m of removed) counts[m.merchantKey] = (counts[m.merchantKey] ?? 0) - 1;
    for (const m of added) counts[m.merchantKey] = (counts[m.merchantKey] ?? 0) + 1;
    for (const k of Object.keys(counts)) if (counts[k] <= 0) delete counts[k];
    if (Object.keys(counts).length > MERCHANT_KEY_LIMIT) {
      overflow = true;
      counts = {};
    }
  }
  const doc: SummaryDoc = { activeCount, merchantCounts: counts, version: s.version + 1, overflow, updatedAt: now };
  tx.set(refs.summary(key), doc);
}

const syncJob = (claimId: string, now: Timestamp) => ({ kind: "sync", claimId, attempts: 0, status: "queued", createdAt: now });

/**
 * Called by submit/resubmit after commit (outside or inside the tx): schedule fingerprint/candidate computation
 * for claim+round (design 6.8 참고 후보 계산 작업). Sets claim.duplicateScan = { round, status: "pending" } is the
 * caller's job inside its transaction; this only enqueues the work (idempotent by claimId+round).
 */
export async function enqueueDuplicateScan(claimId: string, round: number): Promise<void> {
  try {
    await refs.scanJob(`${claimId}_${round}`).create({ kind: "scan", claimId, round, attempts: 0, status: "queued", createdAt: Timestamp.now() });
  } catch (e: any) {
    if (e?.code === 6 || /already exists/i.test(String(e?.message))) return; // ALREADY_EXISTS: idempotent
    throw e;
  }
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
function uniqueBy<T>(xs: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(key(x)) ? false : (seen.add(key(x)), true)));
}
