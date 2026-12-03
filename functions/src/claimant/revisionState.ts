import { precondition } from "../lib/errors";
import { claimantActions } from "../shared/claimRules";
import type { Claim } from "../shared/types";
import type { DraftDoc } from "./types";

/** Checks that the draft still belongs to the current revision and the same link version. */
export function assertRevisionCurrent(claim: Claim | undefined, draft: DraftDoc, draftId: string): asserts claim is Claim {
  if (!claim) precondition("claim_not_found");
  if (!claimantActions(claim).canCancel || claim.round !== draft.baseRound ||
      claim.linkVersion !== draft.linkVersion || draft.fixedEmail !== claim.claimant.email) {
    precondition("revision_stale");
  }
  if (claim.revisionDraftId !== draftId) precondition("revision_replaced");
}
