import { nextAssignmentVersion } from "../claims/common";
// Rejected claims left alone (design.md 6.6 취소와 방치, 6.7 취소 복구 뒤 기한, 7.1, 7.4).
// The clock is rejection.at (after an admin restore it is the restore time, 6.7). Deadlines are Pacific days:
//   30 days -> claim_reject_reminder_30, 83 days -> claim_autocancel_warning_83, 90 days -> auto-cancel.
// Mail keys carry claim + round + restoreNo + kind, so a re-run never sends twice and a restore starts a new
// timeline. Every action re-checks the claim in its own transaction (status rejected, same round and restoreNo,
// deadline reached from the *current* rejection.at), so a late run never acts on an old timeline and a
// resubmit that commits first wins (6.6 "먼저 커밋된 쪽이 이긴다").
import { db, Timestamp } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { prepareRelease } from "../duplicates/reserve";
import type { Claim } from "../shared/types";
import { coarseCutoffMs, daysSince } from "./days";
import { mailEventExists } from "./mail";
import { PartialFailure, type JobCtx } from "./runner";

export const REJECT_REMINDER_DAYS = 30;
export const AUTOCANCEL_WARNING_DAYS = 83;
export const AUTOCANCEL_DAYS = 90;
export const AUTO_CANCEL_REASON = "반려 후 90일 동안 다시 제출되지 않아 자동 취소";

type Kind = "reminder30" | "warning83";
const MAIL_TYPE: Record<Kind, string> = {
  reminder30: "claim_reject_reminder_30",
  warning83: "claim_autocancel_warning_83",
};
const KIND_DAYS: Record<Kind, number> = { reminder30: REJECT_REMINDER_DAYS, warning83: AUTOCANCEL_WARNING_DAYS };

export interface Expected {
  round: number;
  restoreNo: number;
}

export const rejectMailKey = (kind: Kind, claimId: string, e: Expected) => `${MAIL_TYPE[kind]}:${claimId}:${e.round}:${e.restoreNo}`;

const claimRef = (id: string) => db.doc(`claims/${id}`);

/** Days since the current rejection clock, or null when the claim is not a rejected claim with a clock. */
function rejectedDays(c: Claim | undefined, today: string): number | null {
  if (!c || c.status !== "rejected") return null;
  const at = (c.restoreInfo?.restoredAt ?? c.rejection?.at)?.toMillis?.();
  if (typeof at !== "number") return null;
  return daysSince(at, today);
}

const sameTimeline = (c: Claim, e: Expected) => c.round === e.round && (c.restoreNo ?? 0) === e.restoreNo;

/** Send one timeline mail if still due and not yet sent for this round + restoreNo. Returns true if enqueued. */
export async function sendRejectMail(kind: Kind, claimId: string, e: Expected, today: string): Promise<boolean> {
  const key = rejectMailKey(kind, claimId, e);
  return db.runTransaction(async (tx) => {
    const c = (await tx.get(claimRef(claimId))).data() as Claim | undefined;
    const exists = await mailEventExists(tx, key);
    const days = rejectedDays(c, today);
    if (exists || days === null || !sameTimeline(c!, e)) return false;
    if (days < KIND_DAYS[kind] || days >= AUTOCANCEL_DAYS) return false;
    enqueueMail(tx, {
      type: MAIL_TYPE[kind],
      claimId,
      to: [{ kind: "claimant", email: c!.claimant.email }],
      data: { claimNo: c!.claimNo, round: c!.round },
      dedupeKey: key,
    });
    return true;
  });
}

/**
 * 90-day auto-cancel (6.7 "취소" row): release all duplicate reservations, status cancelled, linkVersion +1,
 * closedAt, cancelled event (actor system), claim_cancelled mail (by 'auto'). Returns true if it cancelled.
 */
export async function autoCancelClaim(claimId: string, e: Expected, today: string): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const ref = claimRef(claimId);
    const c = (await tx.get(ref)).data() as Claim | undefined;
    const days = rejectedDays(c, today);
    if (days === null || !sameTimeline(c!, e) || days < AUTOCANCEL_DAYS) return false;
    const claim = c!;
    const release = await prepareRelease(tx, { claimId });

    const now = Timestamp.now();
    release.commit(tx);
    tx.update(ref, {
      status: "cancelled",
      cancelled: { by: "auto", reason: AUTO_CANCEL_REASON, at: now, fromStatus: "rejected" },
      linkVersion: (claim.linkVersion ?? 0) + 1, // 이전 수정·취소 링크 무효
      assignee: null,
      assignmentVersion: nextAssignmentVersion(claim),
      currentAssigneeIds: [],
      revisionDraftId: null,
      closedAt: now,
      updatedAt: now,
    });
    tx.create(ref.collection("events").doc(), {
      type: "cancelled",
      round: claim.round,
      stage: null,
      actor: "system",
      reason: AUTO_CANCEL_REASON,
      details: { by: "auto", restoreNo: claim.restoreNo ?? 0, days },
      fromStatus: "rejected",
      toStatus: "cancelled",
      at: now,
    });
    enqueueMail(tx, {
      type: "claim_cancelled",
      claimId,
      to: [{ kind: "claimant", email: claim.claimant.email }],
      data: { claimNo: claim.claimNo, by: "auto" },
      dedupeKey: `claim_cancelled_auto:${claimId}:${claim.round}:${claim.restoreNo ?? 0}`,
    });
    return true;
  });
}

/** dailyJobs task: find rejected claims whose 30/83/90-day deadline is today or earlier and act once. */
export async function processRejectedClaims(ctx: JobCtx) {
  const cutoff = Timestamp.fromMillis(coarseCutoffMs(ctx.nowMs, REJECT_REMINDER_DAYS));
  const rejected = db.collection("claims").where("status", "==", "rejected");
  const [ordinary, restored] = await Promise.all([
    rejected.where("rejection.at", "<=", cutoff).get(),
    rejected.where("restoreInfo.restoredAt", "<=", cutoff).get(),
  ]);
  const candidates = new Map([...ordinary.docs, ...restored.docs].map((d) => [d.id, d]));
  const out = { candidates: candidates.size, reminders30: 0, warnings83: 0, cancelled: 0, failed: 0 };
  for (const d of candidates.values()) {
    const c = d.data() as Claim;
    const days = rejectedDays(c, ctx.today);
    if (days === null || days < REJECT_REMINDER_DAYS) continue;
    const e: Expected = { round: c.round, restoreNo: c.restoreNo ?? 0 };
    try {
      if (days >= AUTOCANCEL_DAYS) {
        if (await autoCancelClaim(d.id, e, ctx.today)) out.cancelled++;
      } else if (days >= AUTOCANCEL_WARNING_DAYS) {
        // A missed 30-day reminder is not sent late once the 83-day warning is due.
        if (await sendRejectMail("warning83", d.id, e, ctx.today)) out.warnings83++;
      } else if (await sendRejectMail("reminder30", d.id, e, ctx.today)) out.reminders30++;
    } catch {
      out.failed++;
    }
  }
  if (out.failed) throw new PartialFailure(`${out.failed} rejected claim(s) failed`, out);
  return out;
}
