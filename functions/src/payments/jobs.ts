// Functions used by the jobs module (design.md 6.4, 7.4): daily deposit reminders and weekly unpaid list.
import { logger } from "firebase-functions/v2";
import { db, FieldValue } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { addDays } from "../shared/time";
import { eachIsolated, PartialFailure } from "../jobs/runner";
import type { Claim } from "../shared/types";
import { addClaimEvent, claimRef, paymentRef, type PaymentDoc } from "./common";

/** Next reminder date: keep the D+7+3k grid, skipping dates already in the past (missed job runs). */
export function nextReminderAfter(current: string, everyDays: number, todayPacific: string): string {
  let next = addDays(current, everyDays);
  while (next <= todayPacific) next = addDays(next, everyDays);
  return next;
}

/**
 * Finds payments with status sent and nextReminderOn <= today (not "== today", so a failed day is caught up),
 * and per payment in one transaction: re-checks the state, enqueues deposit_reminder with dedupe key
 * deposit_reminder:{paymentId}:{n}, and advances nextReminderOn. Safe to run twice on the same day.
 * A payment whose transaction throws is skipped and counted; the rest still run, then PartialFailure is thrown
 * (counts: sent, failed, paymentIds, failedIds) so the job run records the failure and the next day retries it.
 */
export async function sendDueDepositReminders(todayPacific: string): Promise<{ sent: number; paymentIds: string[] }> {
  const due = await db
    .collection("payments")
    .where("status", "==", "sent")
    .where("nextReminderOn", "<=", todayPacific)
    .get();
  const paymentIds: string[] = [];
  const failedIds: string[] = [];
  // Each payment is isolated (7.4): one bad payment must not stop the later ones' reminders.
  const failed = await eachIsolated(due.docs, async (d) => {
    const did = await db.runTransaction(async (tx) => {
      const snap = await tx.get(paymentRef(d.id));
      const p = snap.data() as PaymentDoc | undefined;
      if (!p || p.status !== "sent" || !p.nextReminderOn || p.nextReminderOn > todayPacific) return false;
      const claimSnaps = await tx.getAll(...p.claimIds.map(claimRef));
      const n = (p.remindersSent ?? 0) + 1;
      const everyDays = p.reminderSchedule?.everyDays ?? 3;
      tx.update(paymentRef(d.id), {
        remindersSent: n,
        nextReminderOn: nextReminderAfter(p.nextReminderOn, everyDays, todayPacific),
        lastReminderOn: todayPacific,
      });
      const first = claimSnaps[0]?.data() as Claim | undefined;
      enqueueMail(tx, {
        type: "deposit_reminder",
        claimId: p.claimIds[0],
        paymentId: d.id,
        to: [{ kind: "claimant", email: first?.claimant.email ?? p.claimantEmailKey }],
        data: { checkNumber: p.checkNumber, totalCents: p.totalCents, claimNos: p.claimNos, reminderNo: n },
        dedupeKey: `deposit_reminder:${d.id}:${n}`,
      });
      claimSnaps.forEach((s) => {
        const c = s.data() as Claim | undefined;
        if (!c) return;
        addClaimEvent(tx, s.id, {
          type: "deposit_reminder",
          round: c.round,
          stage: null,
          actor: "system",
          reason: null,
          fromStatus: c.status,
          toStatus: c.status,
          at: FieldValue.serverTimestamp(),
        });
      });
      return true;
    });
    if (did) paymentIds.push(d.id);
  }, (d, e) => {
    failedIds.push(d.id);
    logger.error("deposit reminder failed", { paymentId: d.id, error: e instanceof Error ? e.message : String(e) });
  });
  if (failed) {
    throw new PartialFailure(`${failed} deposit reminder(s) failed`, { sent: paymentIds.length, failed, paymentIds, failedIds });
  }
  return { sent: paymentIds.length, paymentIds };
}

export interface UnpaidItem {
  paymentId: string;
  checkNumber: string;
  claimNos: string[];
  sentOn: string;
  totalCents: number;
  payeeName: string;
  remindersSent: number;
}

/** Weekly finance list (7.1 미입금 30일 넘은 수표): sent payments whose block date has arrived. */
export async function listUnpaidOver30(todayPacific: string): Promise<UnpaidItem[]> {
  const snap = await db
    .collection("payments")
    .where("status", "==", "sent")
    .where("blocksNewClaimsFrom", "<=", todayPacific)
    .get();
  return snap.docs
    .map((d) => {
      const p = d.data() as PaymentDoc;
      return {
        paymentId: d.id,
        checkNumber: p.checkNumber,
        claimNos: p.claimNos ?? [],
        sentOn: p.sentOn,
        totalCents: p.totalCents,
        payeeName: p.payee.nameEn,
        remindersSent: p.remindersSent ?? 0,
      };
    })
    .sort((a, b) => a.sentOn.localeCompare(b.sentOn));
}
