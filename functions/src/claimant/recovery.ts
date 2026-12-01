// Submit commit recovery (design.md 6.9.7 "통계가 제출을 막지 않게 (복구 순서)", 6.8 제출 키).
//
// A submit/resubmit commit transaction that ends with a *technical* error (contention limit, transient outage,
// deadline, lost response) may still have committed. submitClaim/resubmitClaim then recover inside the same call:
//   1. Check the draft's owner and kind, then read the decision record of this call's exact submission key
//      (submitDecisions/{key}) BEFORE any lock check (a committed rejection has already released the lock).
//      accepted -> return that record's claim id and round; rejected -> return that rejection, never charged again.
//      A draft being "submitted" alone is not success: it may be another tab's submission under another key.
//   2. No record for this key and the original lock fully intact (assertLockOwned: draft open, same lock id, lock
//      not expired, draft and lock version unchanged) -> commit again in the same transaction with only the required
//      parts (mode "required"). Every business check runs again. Optional parts are the ones dropped here: the
//      auto-read statistics event (6.9.7, that round's statistics are left out) and the own-claim comparison (6.10,
//      the round is marked "unchecked"). A failure of either optional part itself (OcrStatFailure / OwnDupFailure:
//      missing index, outage) counts as technical, so either one alone can make the call fall back to "required".
//   3. Otherwise do not commit: the call fails like any other submit failure (the screen resubmits with a new lock
//      and starts again from the decision record).
// Business results (duplicate rejections, rejection limits, business errors, form validation) are normal outcomes,
// never technical errors, so they never enter this path; decision records and limit charges happen once.
// While the outcome is undetermined, uploads and archived copies stay (the caller deletes nothing on errors).
import type { Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import type { Claim } from "../shared/types";
import { db } from "../lib/firebase";
import { fail } from "../lib/errors";
import { OwnDupFailure } from "../duplicates/ownSubmit";
import { OcrStatFailure } from "../ocr/stats";
import type { ReservationConflict } from "../duplicates/reserve";
import { loadDraftInTx } from "./drafts";
import { assertLockOwned } from "./lock";
import { decisionRef } from "./decisions";
import type { DraftKind, SubmitDecisionDoc } from "./types";

export type CommitOutcome =
  | { kind: "accepted"; claimId: string; claimNo: string; round: number }
  | { kind: "duplicate"; conflicts: ReservationConflict[] }
  | { kind: "limit" }
  | { kind: "error"; reason: string; details?: Record<string, unknown> };

/**
 * "full": the normal commit with the optional parts (auto-read statistics 6.9.7, own-claim comparison 6.10).
 * "required": recovery re-commit without any optional part (6.9.7 step 2).
 */
export type CommitMode = "full" | "required";

/** The optional parts a commit includes in this mode (both are dropped together in "required"). */
export const optionalParts = (mode: CommitMode) => ({ ocrStats: mode === "full", ownDuplicates: mode === "full" });

// gRPC status codes of transient failures: CANCELLED, UNKNOWN, DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED, ABORTED
// (incl. "too much contention"), INTERNAL, UNAVAILABLE.
const TRANSIENT_GRPC = new Set([1, 2, 4, 8, 10, 13, 14]);
const TRANSIENT_NET = /^(ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|ESOCKETTIMEDOUT)$/;

/** Technical error = the commit's result is unknown. HttpsErrors are business outcomes thrown by our own code. */
export function isTechnicalError(e: unknown): boolean {
  if (e instanceof HttpsError) return false;
  // 6.10: the own-claim comparison made the commit fail -> commit again without it.
  if (e instanceof OwnDupFailure) return true;
  // 6.9.7: the statistics reads made the commit fail -> commit again without statistics.
  if (e instanceof OcrStatFailure) return true;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "number") return TRANSIENT_GRPC.has(code);
  if (typeof code === "string") return TRANSIENT_NET.test(code);
  return false;
}

/** The result stored for this exact submission key (step 1). Reads only. */
async function outcomeFromDecision(tx: Transaction, dec: SubmitDecisionDoc): Promise<CommitOutcome> {
  if (dec.result === "rejected") return { kind: "duplicate", conflicts: dec.conflicts as ReservationConflict[] };
  if (!dec.claimId || dec.round === null) fail("internal", "decision_incomplete");
  const c = (await tx.get(db.doc(`claims/${dec.claimId}`))).data() as Claim | undefined;
  if (!c) fail("internal", "claim_missing");
  return { kind: "accepted", claimId: dec.claimId, claimNo: c.claimNo, round: dec.round };
}

export interface RecoveryArgs {
  uid: string;
  draftId: string;
  kinds: DraftKind[];
  /** This call's exact submission key (6.8). */
  key: string;
  lockId: string;
  version: number;
}

/** The recovery transaction body (steps 1-3). Exported for tests. */
export async function recoveryTx(
  tx: Transaction,
  a: RecoveryArgs,
  commit: (tx: Transaction, mode: CommitMode) => Promise<CommitOutcome>,
): Promise<CommitOutcome> {
  const d = await loadDraftInTx(tx, a.uid, a.draftId, a.kinds);
  const dec = (await tx.get(decisionRef(a.key))).data();
  if (dec) return outcomeFromDecision(tx, dec);
  assertLockOwned(d, a.lockId, a.version);
  return commit(tx, "required");
}

/**
 * Run the commit transaction; on a technical error, recover in the same call. Errors from the recovery itself
 * (lock lost, draft changed, another technical error) are thrown to the caller, which releases its own lock (if it
 * still holds it) and keeps uploads and copies for the cleanup job.
 */
export async function commitWithRecovery(
  a: RecoveryArgs,
  commit: (tx: Transaction, mode: CommitMode) => Promise<CommitOutcome>,
): Promise<CommitOutcome> {
  try {
    return await db.runTransaction((tx) => commit(tx, "full"));
  } catch (e) {
    if (!isTechnicalError(e)) throw e;
    logger.warn("submit commit ended with a technical error; recovering", {
      draftId: a.draftId,
      code: (e as { code?: unknown }).code ?? null,
      ownDuplicateCheck: e instanceof OwnDupFailure,
      ocrStats: e instanceof OcrStatFailure,
    });
    return db.runTransaction((tx) => recoveryTx(tx, a, commit));
  }
}
