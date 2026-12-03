// requestClaimLinks (design.md 10.3 링크 다시 받기, 6.4 [입금 완료 링크를 이메일로 다시 받기]).
// Sends links for what can be done now, only to the verified email. Always answers the same way (no hint whether
// the email has claims, and rate-limit hits are silent): email/IP 1 hour 3 times.
import { z } from "zod";
import type { Claim } from "../shared/types";
import type { ClaimStatus } from "../shared/constants";
import { claimantActions } from "../shared/claimRules";
import { db } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp } from "../lib/session";
import { hitLimits } from "../lib/rateLimit";
import { enqueueMail } from "../lib/mailEvents";
import { draftIdSchema, loadDraft, requireVerified } from "./drafts";
import type { ClaimLinkPurpose } from "../lib/links";

const IN_PROGRESS: ClaimStatus[] = ["dept_review", "chair_review", "finance_review", "check_pending", "check_sent", "rejected"];

/** Purposes per claim state (same rule as the view screen and mail templates via canRevise). */
export function purposesFor(c: Pick<Claim, "status" | "round" | "paymentId">): ClaimLinkPurpose[] {
  const { canEdit, canCancel } = claimantActions(c);
  if (canCancel) return canEdit ? ["view", "edit", "cancel"] : ["view", "cancel"];
  if (c.status === "check_sent" && c.paymentId) return ["view", "deposit"];
  return ["view"];
}

export const requestClaimLinksDef = defineCallable({ schema: z.object({ draftId: draftIdSchema }) }, async ({ draftId }, req) => {
  const { draft } = await loadDraft(req, draftId, ["new", "lookup"]); // design 10.3: lookup and new drafts only
  const { email, emailKey } = requireVerified(draft);
  const same = { requested: true };
  try {
    await hitLimits([
      { key: `claimLinks:email:${emailKey}`, max: 3, windowSeconds: 3600 },
      { key: `claimLinks:ip:${clientIp(req)}`, max: 3, windowSeconds: 3600 },
    ]);
  } catch {
    return same;
  }
  const snap = await db.collection("claims").where("claimantEmailKey", "==", emailKey).limit(200).get();
  const items = snap.docs
    .map((s) => ({ id: s.id, c: s.data() as Claim }))
    .filter(({ c }) => IN_PROGRESS.includes(c.status))
    .sort((a, b) => a.c.claimNo.localeCompare(b.c.claimNo))
    .map(({ id, c }) => ({ claimId: id, claimNo: c.claimNo, purposes: purposesFor(c) }));
  if (items.length) {
    await db.runTransaction(async (tx) => {
      enqueueMail(tx, { type: "deposit_links_resend", to: [{ kind: "claimant", email }], data: { items } });
    });
  }
  return same;
});
