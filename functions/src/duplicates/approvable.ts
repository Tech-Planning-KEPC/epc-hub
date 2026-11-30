// Finance approval gate (design 6 table finance_review row, 6.8 재정부 승인 트랜잭션). Reads only.
import type { Transaction } from "firebase-admin/firestore";
import type { Claim, ClaimFile, ReceiptEntry } from "../shared/types";
import { merchantCountKey, metaKeyOf, refs } from "./keys";
import type { ConfirmationRecord, ReviewDoc, SummaryDoc } from "./model";

export type ApprovableResult =
  | { ok: true }
  | { ok: false; reason: "scan_pending" | "scan_unacknowledged" | "duplicate_unconfirmed" | "duplicate_changed" };

/** Does a stored confirmation still describe this entry's current evidence? (hash list compared in order) */
export function confirmationMatches(rec: ConfirmationRecord | undefined, round: number, e: ReceiptEntry, fileHashes: string[]): boolean {
  if (!rec) return false;
  return (
    rec.round === round &&
    rec.receiptId === e.receiptId &&
    rec.metaKey === metaKeyOf(e.receiptDate, e.receiptAmountCents) &&
    rec.merchantKey === merchantCountKey(e.merchantKey) &&
    rec.fileIds.join("|") === e.fileIds.join("|") &&
    rec.fileHashes.join("|") === fileHashes.join("|")
  );
}

/**
 * Used by workflow approveClaim at the finance stage (design 6 table, 6.8 재정부 승인 트랜잭션): duplicateScan
 * is done for the current round (or partial/failed acknowledged), and every exception-request receipt has a
 * matching [중복 아님 확인] whose summary `version` is unchanged. Reads only.
 */
export async function checkFinanceApprovable(
  tx: Transaction,
  args: { claimId: string; claim: Claim },
): Promise<ApprovableResult> {
  const { claimId, claim } = args;
  const round = claim.round;
  const reviewSnap = await tx.get(refs.review(claimId));
  const review = (reviewSnap.data() ?? {}) as ReviewDoc;

  const scan = claim.duplicateScan;
  if (!scan || scan.round !== round || scan.status === "pending") return { ok: false, reason: "scan_pending" };
  if (scan.status !== "done" && !review.scanAck?.[String(round)]) return { ok: false, reason: "scan_unacknowledged" };

  const exceptions = claim.entries.filter((e) => !!e.duplicateException);
  if (!exceptions.length) return { ok: true };
  const confs = review.confirmations?.[String(round)] ?? {};
  if (exceptions.some((e) => !confs[e.receiptId])) return { ok: false, reason: "duplicate_unconfirmed" };

  const fileIds = [...new Set(exceptions.flatMap((e) => e.fileIds))];
  const keys = [...new Set(exceptions.map((e) => metaKeyOf(e.receiptDate, e.receiptAmountCents)))];
  const [fileSnaps, sumSnaps] = await Promise.all([
    Promise.all(fileIds.map((f) => tx.get(refs.file(claimId, f)))),
    Promise.all(keys.map((k) => tx.get(refs.summary(k)))),
  ]);
  const sha = new Map(fileIds.map((f, i) => [f, (fileSnaps[i].data() as ClaimFile | undefined)?.originalSha256 ?? ""]));
  const version = new Map(keys.map((k, i) => [k, (sumSnaps[i].data() as SummaryDoc | undefined)?.version ?? -1]));
  for (const e of exceptions) {
    const rec = confs[e.receiptId];
    if (!confirmationMatches(rec, round, e, e.fileIds.map((f) => sha.get(f) ?? ""))) return { ok: false, reason: "duplicate_changed" };
    if (version.get(rec.metaKey) !== rec.version) return { ok: false, reason: "duplicate_changed" };
  }
  return { ok: true };
}
