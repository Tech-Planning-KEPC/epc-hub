// Claim rules shared by templates, link reissue, revision start, and screens (design.md 6.6 회차 한도 안내).
import { LIMITS, type ClaimStatus } from "./constants";

/** Total submitted-round limit, including voluntary revisions. */
export const canRevise = (round: number) => round < LIMITS.maxRounds;
/** After the 9th round is rejected, the next submission is the last chance. */
export const nextSubmissionIsLast = (round: number) => round === LIMITS.maxRounds - 1;
export function claimantActions(claim: { status: ClaimStatus; round: number }) {
  const canCancel = claim.status === "dept_review" || claim.status === "chair_review" || claim.status === "rejected";
  const canEdit = canCancel && canRevise(claim.round);
  return { canEdit, canCancel, lastChance: canEdit && nextSubmissionIsLast(claim.round) };
}

/** Rejection reasons must be at least 5 chars after trimming (design.md 6). */
export const isValidReason = (s: string, min = 5) => typeof s === "string" && s.trim().length >= min;
