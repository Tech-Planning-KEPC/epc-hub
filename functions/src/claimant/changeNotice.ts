import type { Transaction } from "firebase-admin/firestore";
import type { Claim } from "../shared/types";
import { enqueueMail } from "../lib/mailEvents";

export function notifyPreviousApprover(tx: Transaction, claimId: string, claim: Claim, kind: "cancelled" | "resubmitted") {
  const approval = claim.approvals.dept;
  if (!approval) return;
  const restoreNo = claim.restoreNo ?? 0;
  const type = kind === "cancelled" ? "approved_claim_withdrawn" : "approved_claim_resubmitted";
  enqueueMail(tx, {
    type,
    claimId,
    to: [{ kind: "account", accountId: approval.accountId, holderRound: approval.holderRound }],
    data: { claimNo: claim.claimNo, round: claim.round, restoreNo },
    dedupeKey: `${type}:${claimId}:${claim.round}:${restoreNo}:${approval.accountId}:${approval.holderRound}`,
  }, { createOnly: true });
}
