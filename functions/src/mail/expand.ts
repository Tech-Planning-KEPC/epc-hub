// Step 2 of the pipeline: mail event -> one mailJob per normalized address (design.md 7.2).
// Job id = eventId + address, so expanding twice (trigger + worker, or re-expansion) never adds jobs and an
// address that already got its mail is never mailed again.
import type { MailEvent, MailRecipient } from "../shared/types";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { resolveRecipients, type ResolvedAddress } from "./recipients";
import { CODE_TYPES } from "./recheck";
import { codeScrubUpdate, TERMINAL_JOB_STATUSES } from "./scrub";

export const jobIdFor = (eventId: string, address: string) => `${eventId}__${address.replace(/\//g, "%2F")}`;

/**
 * 7.1 "받을 사람이 없을 때": who receives the mail when the main recipients resolve to no address.
 * Types not listed (e.g. approval_request) become `no_recipient` and are re-expanded when an address is verified.
 */
const FALLBACK: Record<string, MailRecipient[]> = {
  finance_review_request: [{ kind: "admins" }, { kind: "ops" }],
  check_pending_overdue: [{ kind: "ops" }],
  unpaid_checks_weekly: [{ kind: "ops" }],
  unregistered_leader_pending: [{ kind: "ops" }],
  reassigned: [{ kind: "admins" }],
  leader_account_reset: [{ kind: "admins" }],
  registration_request: [{ kind: "admins" }],
  password_reset_request: [{ kind: "admins" }],
  registration_completed: [{ kind: "ops" }],
  registration_escalated: [{ kind: "ops" }],
  credential_op_stuck: [{ kind: "ops" }],
  initial_login_expired: [{ kind: "ops" }],
  last_finance_quarantined: [{ kind: "ops" }],
  mail_daily_volume_warning: [{ kind: "ops" }],
  chair_unavailable: [{ kind: "ops" }],
  admin_queue_entered: [{ kind: "ops" }],
  job_failed: [{ kind: "ops" }],
  mail_failures_summary: [{ kind: "ops" }],
};

export interface ExpandOutcome {
  /** `already_expanded`: the event was reset to pending by a re-enqueue (same dedupeKey) after it had jobs. */
  status: "expanded" | "no_recipient" | "skipped" | "already_expanded";
  jobIds: string[];
}

/**
 * Expand an event. Only events in `pending` are expanded (re-expansion first puts the event back to pending).
 * Address resolution happens outside the transaction; the transaction re-checks the event status and creates
 * only the job docs that do not exist yet.
 *
 * Re-enqueue safety: lib/mailEvents.enqueueMail with a dedupeKey uses tx.set, which overwrites an existing event
 * (status back to `pending`, all our markers gone). The jobs of an event are the durable record that it was
 * expanded: if any job of this event exists, the event is NOT expanded again (no new addresses, no new sends,
 * existing jobs untouched) and is only marked `expanded` again. Events that never produced a job (no_recipient)
 * have no jobs, so their re-expansion (contract.reexpandNoRecipientEvents) still works.
 */
export async function expandEvent(eventId: string): Promise<ExpandOutcome> {
  const ref = db.doc(`mailEvents/${eventId}`);
  const first = await ref.get();
  const ev = first.data() as MailEvent | undefined;
  if (!ev || ev.status !== "pending") return { status: "skipped", jobIds: [] };
  const jobsOfEvent = db.collection("mailJobs").where("eventId", "==", eventId);
  const prior = await jobsOfEvent.limit(1).get();
  if (!prior.empty) return markAlreadyExpanded(eventId);

  const to = await resolveRecipients(ev.to);
  let toAddrs: ResolvedAddress[] = to.addresses;
  let usedFallback = false;
  if (toAddrs.length === 0 && FALLBACK[ev.type]) {
    toAddrs = (await resolveRecipients(FALLBACK[ev.type])).addresses;
    usedFallback = toAddrs.length > 0;
  }
  const cc = await resolveRecipients(ev.cc ?? [], { ignoreHolderRound: true });
  const ccAddrs = cc.addresses.filter((c) => !toAddrs.some((t) => t.address === c.address));

  const planned = [
    ...toAddrs.map((a) => ({ ...a, role: "to" as const })),
    ...ccAddrs.map((a) => ({ ...a, role: "cc" as const })),
  ];

  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() as MailEvent | undefined;
    if (!cur || cur.status !== "pending") return { status: "skipped" as const, jobIds: [] };
    // Re-checked inside the transaction (a concurrent expansion may have created jobs meanwhile).
    const priorJobs = await tx.get(jobsOfEvent.limit(1));
    if (!priorJobs.empty) return { status: "retry_already" as const, jobIds: [] };
    const refs = planned.map((p) => db.doc(`mailJobs/${jobIdFor(eventId, p.address)}`));
    const existing = await Promise.all(refs.map((r) => tx.get(r)));

    if (toAddrs.length === 0 && ccAddrs.length === 0) {
      tx.update(ref, {
        status: "no_recipient",
        noRecipientAccountIds: to.missingAccountIds,
        expandedAt: FieldValue.serverTimestamp(),
        // A code mail that cannot be delivered is finished: do not keep the code.
        ...(CODE_TYPES.has(cur.type) ? codeScrubUpdate() : {}),
      });
      return { status: "no_recipient" as const, jobIds: [] };
    }
    const nowTs = Timestamp.now();
    planned.forEach((p, i) => {
      if (existing[i].exists) return;
      tx.create(refs[i], {
        eventId,
        type: cur.type,
        claimId: cur.claimId ?? null,
        paymentId: cur.paymentId ?? null,
        address: p.address,
        role: p.role,
        source: p.source,
        status: "queued",
        attempts: 0,
        nextAttemptAt: nowTs,
        leaseId: null,
        leaseExpiresAt: null,
        unknownRetried: false,
        lastError: null,
        sentAt: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    tx.update(ref, {
      status: "expanded",
      jobCount: planned.length,
      usedFallback,
      // 7.1 위원장·재정부 반려: cc accounts without an address are recorded as missing (누락 기록).
      missingToAccountIds: to.missingAccountIds,
      missingCcAccountIds: cc.missingAccountIds,
      noRecipientAccountIds: FieldValue.delete(),
      expandedAt: FieldValue.serverTimestamp(),
    });
    return { status: "expanded" as const, jobIds: refs.map((r) => r.id) };
  }).then((r) => (r.status === "retry_already" ? markAlreadyExpanded(eventId) : r));
}

/**
 * The event already has jobs (re-enqueued with the same dedupeKey, or a concurrent expansion won): put it back to
 * `expanded` without touching or adding jobs. A code event whose jobs are all done loses its (new) code too.
 */
async function markAlreadyExpanded(eventId: string): Promise<ExpandOutcome> {
  const ref = db.doc(`mailEvents/${eventId}`);
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() as MailEvent | undefined;
    if (!cur || cur.status !== "pending") return { status: "skipped" as const, jobIds: [] };
    const jobs = await tx.get(db.collection("mailJobs").where("eventId", "==", eventId));
    const allDone = jobs.docs.every((d) => TERMINAL_JOB_STATUSES.has(String(d.get("status"))));
    tx.update(ref, {
      status: "expanded",
      jobCount: jobs.size,
      reenqueuedAt: FieldValue.serverTimestamp(),
      ...(CODE_TYPES.has(cur.type) && allDone ? codeScrubUpdate() : {}),
    });
    return { status: "already_expanded" as const, jobIds: [] };
  });
}
