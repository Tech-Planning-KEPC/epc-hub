// CONTRACT (owner: payments module). Used by claimant module (checkClaimantEligibility, submitClaim).
import type { Transaction } from "firebase-admin/firestore";

/**
 * Design 6.4: new claims from this claimant email are blocked if any payment with status "sent" for this
 * claimantEmailKey has blocksNewClaimsFrom <= today (Pacific date). Pass a transaction to read inside it.
 */
export async function isClaimantBlocked(
  emailKey: string,
  todayPacific: string,
  tx?: Transaction,
): Promise<{ blocked: boolean; paymentIds: string[] }> {
  void emailKey;
  void todayPacific;
  void tx;
  throw new Error("isClaimantBlocked: not implemented yet (payments module)");
}
