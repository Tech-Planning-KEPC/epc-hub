// In-claim duplicate rules (design 6.8 비교 대상 / ② 판정 "같은 청구 안"). Pure; also usable by
// checkDraftDuplicates (claimant module) so that the draft screen and the submit transaction agree.
import type { ReceiptForReservation, ReservationConflict } from "./reserve";

type R = Pick<ReceiptForReservation, "receiptId" | "receiptDate" | "receiptAmountCents" | "merchantKey" | "exceptionReason"> & {
  files: { originalSha256: string }[];
};

/** ② match: same date and amount, and same normalized merchant or either side is [상호 없음]. */
export const sameInfo = (
  a: Pick<R, "receiptDate" | "receiptAmountCents" | "merchantKey">,
  b: Pick<R, "receiptDate" | "receiptAmountCents" | "merchantKey">,
) =>
  a.receiptDate === b.receiptDate &&
  a.receiptAmountCents === b.receiptAmountCents &&
  (a.merchantKey === null || b.merchantKey === null || a.merchantKey === b.merchantKey);

export const hasException = (r: Pick<R, "exceptionReason">) => !!r.exceptionReason && r.exceptionReason.trim().length >= 10;

/**
 * Same file used twice within the claim (no exception possible), and same info on two or more cards where not
 * every such card carries an exception reason (each card without one is flagged).
 */
export function findInClaimConflicts(receipts: R[]): ReservationConflict[] {
  const out: ReservationConflict[] = [];
  const seen = new Map<string, string>(); // sha -> first receiptId
  const fileHit = new Set<string>();
  for (const r of receipts) {
    const local = new Set<string>();
    for (const f of r.files) {
      const owner = seen.get(f.originalSha256);
      if (owner !== undefined || local.has(f.originalSha256)) {
        fileHit.add(r.receiptId);
        if (owner !== undefined) fileHit.add(owner);
      } else seen.set(f.originalSha256, r.receiptId);
      local.add(f.originalSha256);
    }
  }
  for (const id of fileHit) out.push({ receiptId: id, kind: "same_file_in_claim" });

  for (let i = 0; i < receipts.length; i++) {
    const a = receipts[i];
    if (hasException(a)) continue;
    if (receipts.some((b, j) => j !== i && sameInfo(a, b))) out.push({ receiptId: a.receiptId, kind: "same_info_in_claim" });
  }
  return out;
}
