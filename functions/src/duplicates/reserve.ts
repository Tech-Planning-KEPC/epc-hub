// CONTRACT (owner: duplicates module). Used by claimant submitClaim / resubmitClaim / cancelClaim and by
// workflow adminRestoreCancelledClaim. Implements design 6.8 ① same file and ② same info checks plus
// reservation documents (receiptFileHashes, receiptMetaKeys + members). Pattern: prepare* = reads, commit() = writes.
import type { Transaction } from "firebase-admin/firestore";
import type { Claim } from "../shared/types";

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
}

export interface ReservationPrep {
  ok: boolean;
  conflicts: ReservationConflict[];
  /** Warnings to store on the claim (exception requests, no-merchant) — shown to approvers without other-claim info. */
  warnings: Claim["duplicateWarnings"];
  /** Writes reservations (only call when ok). Net change vs the claim's previous active members (resubmit). */
  commit(tx: Transaction): void;
}

/**
 * mode "submit": new claim. "resubmit": diff against this claim's current reservations (own members excluded
 * from conflict counting). "restore": re-register everything after cancel; any conflict => restore impossible.
 */
export async function prepareReservations(
  tx: Transaction,
  args: { claimId: string; round: number; receipts: ReceiptForReservation[]; mode: "submit" | "resubmit" | "restore" },
): Promise<ReservationPrep> {
  void tx;
  void args;
  throw new Error("prepareReservations: not implemented yet (duplicates module)");
}

/** Release every reservation owned by this claim (cancel). Also marks fingerprint members released. */
export async function prepareRelease(tx: Transaction, args: { claimId: string }): Promise<{ commit(tx: Transaction): void }> {
  void tx;
  void args;
  throw new Error("prepareRelease: not implemented yet (duplicates module)");
}

/**
 * Called by submit/resubmit after commit (outside or inside the tx): schedule fingerprint/candidate computation
 * for claim+round (design 6.8 참고 후보 계산 작업). Sets claim.duplicateScan = { round, status: "pending" } is the
 * caller's job inside its transaction; this only enqueues the work (idempotent by claimId+round).
 */
export async function enqueueDuplicateScan(claimId: string, round: number): Promise<void> {
  void claimId;
  void round;
  throw new Error("enqueueDuplicateScan: not implemented yet (duplicates module)");
}

/**
 * Used by workflow approveClaim at the finance stage (design 6 table, 6.8 재정부 승인 트랜잭션): duplicateScan
 * is done for the current round (or partial/failed acknowledged), and every exception-request receipt has a
 * matching [중복 아님 확인] whose summary `version` is unchanged. Reads only.
 */
export async function checkFinanceApprovable(
  tx: Transaction,
  args: { claimId: string; claim: Claim },
): Promise<{ ok: true } | { ok: false; reason: "scan_pending" | "scan_unacknowledged" | "duplicate_unconfirmed" | "duplicate_changed" }> {
  void tx;
  void args;
  throw new Error("checkFinanceApprovable: not implemented yet (duplicates module)");
}
