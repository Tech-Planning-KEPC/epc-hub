// checkClaimantEligibility (design.md 6.4 새 청구가 막히는 경우의 화면, 10.3 공개 함수의 응답):
// answers only for a draft whose email has been verified; never reveals anything for unverified emails.
import { z } from "zod";
import { pacificDate } from "../shared/time";
import { defineCallable } from "../lib/callable";
import { isClaimantBlocked } from "../payments/eligibility";
import { draftIdSchema, loadDraft, recheckDeviceVerification, requireVerified } from "./drafts";

export const checkClaimantEligibilityDef = defineCallable({ schema: z.object({ draftId: draftIdSchema }) }, async ({ draftId }, req) => {
  const { draft } = await loadDraft(req, draftId, ["new"]);
  const { emailKey } = requireVerified(draft);
  await recheckDeviceVerification(draft);
  const r = await isClaimantBlocked(emailKey, pacificDate(new Date()));
  // Payment ids are not returned; the screen only needs to know whether to block and offer the link resend.
  return { blocked: r.blocked };
});
