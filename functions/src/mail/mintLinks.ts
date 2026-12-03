// Links minted at send time (design.md 7.2 step 1, 10.3). Nothing here is stored in mailEvents or mailJobs.
// Claimant token payload: { p, c: claimId, v: linkVersion, r: round (edit/cancel), pay: paymentId (deposit), exp }.
import { LINK_TTL_DAYS } from "../shared/constants";
import { claimantActions } from "../shared/claimRules";
import type { OneTimeLinkSpec } from "../shared/mailTypes";
import type { Claim } from "../shared/types";
import { PATHS, withToken } from "../shared/urls";
import { expIn, signToken, type ClaimLinkPurpose } from "../lib/links";

export type ClaimantLinks = Partial<Record<ClaimLinkPurpose, string>>;

const PATH_OF: Record<ClaimLinkPurpose, string> = {
  view: PATHS.claimView,
  edit: PATHS.claimEdit,
  cancel: PATHS.claimCancel,
  deposit: PATHS.claimDeposit,
};

/**
 * Mint the requested claimant links from the current claim state. `edit` is only minted when the claim is
 * rejected and canRevise(round) (6.6 회차 한도); `deposit` only with a payment id.
 */
export function mintClaimantLinks(
  base: string,
  claimId: string,
  claim: Pick<Claim, "round" | "linkVersion" | "status">,
  purposes: ClaimLinkPurpose[],
  paymentId?: string | null,
): ClaimantLinks {
  const out: ClaimantLinks = {};
  const { canEdit, canCancel } = claimantActions(claim);
  for (const p of purposes) {
    if ((p === "edit" && !canEdit) || (p === "cancel" && !canCancel)) continue;
    if (p === "deposit" && !paymentId) continue;
    const payload: Record<string, unknown> = { p, c: claimId, v: claim.linkVersion ?? 0, exp: expIn(LINK_TTL_DAYS[p]) };
    if (p === "edit" || p === "cancel") payload.r = claim.round;
    if (p === "deposit") payload.pay = paymentId;
    out[p] = withToken(base, PATH_OF[p], signToken(payload as { p: string; exp: number }));
  }
  return out;
}

/**
 * Purposes still valid for a claim right now (deposit_links_resend re-check at send time, same rule as
 * claimant/links.purposesFor): view always; edit only when rejected and canRevise(round); cancel only when
 * rejected; deposit only when check_sent and its payment is still `sent`.
 */
export function validClaimantPurposes(
  claim: Pick<Claim, "round" | "status" | "paymentId">,
  payment: { status?: string } | null,
): ClaimLinkPurpose[] {
  const out: ClaimLinkPurpose[] = ["view"];
  const { canEdit, canCancel } = claimantActions(claim);
  if (canEdit) out.push("edit");
  if (canCancel) out.push("cancel");
  if (claim.status === "check_sent" && claim.paymentId && payment?.status === "sent") out.push("deposit");
  return out;
}

/** One-time account link from data.link (see shared/mailTypes.ts header). */
export function mintOneTimeLink(base: string, spec: OneTimeLinkSpec | undefined | null): string | null {
  if (!spec || typeof spec.purpose !== "string" || typeof spec.path !== "string" || !(spec.ttlDays > 0)) return null;
  const token = signToken({ ...(spec.payload ?? {}), p: spec.purpose, exp: expIn(spec.ttlDays) });
  return withToken(base, spec.path, token);
}
