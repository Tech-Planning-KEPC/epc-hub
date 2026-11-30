// Claim rules shared by templates, link reissue, revision start, and screens (design.md 6.6 회차 한도 안내).
import { LIMITS } from "./constants";

/** A rejected claim at `round` may be revised and resubmitted only if round < 10. */
export const canRevise = (round: number) => round < LIMITS.maxRounds;
/** After the 9th round is rejected, the next submission is the last chance. */
export const nextSubmissionIsLast = (round: number) => round === LIMITS.maxRounds - 1;
/** Rejection reasons must be at least 5 chars after trimming (design.md 6). */
export const isValidReason = (s: string, min = 5) => typeof s === "string" && s.trim().length >= min;
