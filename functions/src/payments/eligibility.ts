// CONTRACT (owner: payments module). Used by claimant module (checkClaimantEligibility, submitClaim).
import type { Transaction } from "firebase-admin/firestore";
import { db } from "../lib/firebase";
import { emailKeyOf } from "./common";

/**
 * Design 6.4: new claims from this claimant email are blocked if any payment with status "sent" for this
 * claimantEmailKey has blocksNewClaimsFrom <= today (Pacific date). Pass a transaction to read inside it.
 * The block lifts as soon as no overdue `sent` payment remains (deposit or void of the last one).
 */
export async function isClaimantBlocked(
  emailKey: string,
  todayPacific: string,
  tx?: Transaction,
): Promise<{ blocked: boolean; paymentIds: string[] }> {
  const q = db
    .collection("payments")
    .where("claimantEmailKey", "==", emailKeyOf(emailKey))
    .where("status", "==", "sent");
  const snap = tx ? await tx.get(q) : await q.get();
  const paymentIds = snap.docs
    .filter((d) => typeof d.get("blocksNewClaimsFrom") === "string" && d.get("blocksNewClaimsFrom") <= todayPacific)
    .map((d) => d.id)
    .sort();
  return { blocked: paymentIds.length > 0, paymentIds };
}
