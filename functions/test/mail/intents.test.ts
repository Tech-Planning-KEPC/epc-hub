// 1.20 intents and Cloud Tasks for mail (design.md 7.5, 7.5.1 A-C, F).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { countEnqueueFailure, ENQUEUE_FAILURE_ALERT_THRESHOLD, newIntent, scheduleIntent, setTaskEnqueuer, taskIdFor, QUEUE } from "../../src/lib/tasks";
import { expandEvent, jobIdFor } from "../../src/mail/expand";
import { processJob } from "../../src/mail/send";
import { recoverExpiredLease, runDueMailIntents, runMailIntent } from "../../src/mail/intents";
import { reclaimExpiredLeases } from "../../src/mail/worker";
import { expandEventFromTrigger } from "../../src/mail/triggers";
import { adminRetryMailJobDef } from "../../src/mail/jobsAdmin";
import { pacificDate } from "../../src/shared/time";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { markUsed, setTasksFailing, tasks, tasksOf, useFakeTasks } from "../tasks";
import { addEvent, outbox, seedClaim, seedSettings, useJsonTransport, useTransport } from "./setup";

const job = async (id: string) => (await db.doc(`mailJobs/${id}`).get()).data() as any;
const past = (ms = 1000) => Timestamp.fromMillis(Date.now() - ms);

async function oneJob(email = "x@example.com") {
  const ev = await addEvent({ type: "notify_test", to: [{ kind: "address", email }], data: { accountId: "a" } });
  const [jobId] = (await expandEvent(ev)).jobIds;
  return jobId;
}

function transientTransport() {
  useTransport(async () => ({
    async send() {
      throw { code: "ETIMEDOUT" };
    },
  }));
}

/** Make the job's current intent due now (the backoff time has "passed"). */
async function makeDue(jobId: string) {
  await db.doc(`mailJobs/${jobId}`).update({ nextAttemptAt: past(), "intent.runAt": past() });
}

describe("mail intents (7.5.1 A/B)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
    useJsonTransport();
    useFakeTasks();
  });
  afterEach(() => setTaskEnqueuer(null));

  it("retry: the intent is written in the retry transaction, the task is enqueued after commit with id {job}-mail_send-{gen}", async () => {
    transientTransport();
    const jobId = await oneJob();
    expect(await processJob(jobId)).toBe("retry");
    const j = await job(jobId);
    expect(j.status).toBe("retry");
    // lease wrote gen 1 (lease_check), retry wrote gen 2 (mail_send) at the 5-minute backoff time.
    expect(j.intentGen).toBe(2);
    expect(j.intent).toMatchObject({ kind: "mail_send", gen: 2, leaseId: null });
    expect(j.intent.runAt.toMillis()).toBe(j.nextAttemptAt.toMillis());
    expect(j.intent.runAt.toMillis() - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(j.intent.scheduledAt).not.toBeNull();
    const [t] = tasksOf("mail_send");
    expect(t.queue).toBe(QUEUE.mail);
    expect(t.id).toBe(taskIdFor(jobId, "mail_send", 2));
    expect(t.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(t.scheduleTime!.getTime()).toBe(j.intent.runAt.toMillis());
    // Enqueued only after the commit: the doc already carried gen 2 when the enqueue happened.
    expect(t.docIntentGenAtEnqueue).toBe(2);
    // The lease also scheduled its lease check (expiry + 1 min).
    const [lc] = tasksOf("lease_check");
    expect(lc.id).toBe(taskIdFor(jobId, "lease_check", 1));
  });

  it("retry backoff via the task: early → left alone; due → sent; a stale gen does nothing", async () => {
    transientTransport();
    const jobId = await oneJob();
    await processJob(jobId);
    const t = tasksOf("mail_send")[0];
    useJsonTransport();
    // Cloud Tasks ran it before runAt (or the sweep saw it early): nothing changes.
    expect(await runMailIntent(t.payload as any)).toBe("early");
    expect((await job(jobId)).status).toBe("retry");
    await makeDue(jobId);
    // An old-generation task (gen 1 = the lease check of the first attempt, or any older mail_send) is a no-op.
    expect(await runMailIntent({ ...(t.payload as any), gen: 1 })).toBe("stale");
    expect(outbox).toHaveLength(0);
    expect(await runMailIntent(t.payload as any)).toBe("sent");
    expect(outbox).toHaveLength(1);
    const j = await job(jobId);
    expect(j.status).toBe("sent");
    expect(j.intent).toBeNull();
    expect(j.intentGen).toBe(3); // monotonic: the second lease took gen 3
    // The same task delivered twice: stale.
    expect(await runMailIntent(t.payload as any)).toBe("stale");
    expect(outbox).toHaveLength(1);
  });

  it("normal send: the lease check that follows does nothing", async () => {
    const jobId = await oneJob();
    expect(await processJob(jobId)).toBe("sent");
    const [lc] = tasksOf("lease_check");
    expect(lc.scheduleTime!.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
    expect(await runMailIntent(lc.payload as any, Date.now() + 10 * 60_000)).toBe("stale");
    expect((await job(jobId)).status).toBe("sent");
    expect(outbox).toHaveLength(1);
  });

  it("lease check recovers a send cut off part-way exactly once (unknown, unknownRetried), even racing the sweep", async () => {
    const jobId = await oneJob();
    // State right after a lease whose function then died (the lease transaction wrote the lease_check intent).
    const ni = newIntent(0, "lease_check", Date.now() - 1000, "L1");
    await db.doc(`mailJobs/${jobId}`).update({ status: "sending", leaseId: "L1", leaseExpiresAt: past(70_000), attempts: 1, ...ni });
    const payload = { path: `mailJobs/${jobId}`, kind: "lease_check" as const, gen: 1, leaseId: "L1" };
    // The task and the nightly / legacy worker recovery run at the same time: only one may write unknown.
    const [a, b] = await Promise.all([runMailIntent(payload), reclaimExpiredLeases()]);
    // If the sweep side won, its resend intent is due now (the worker / sweep processes it next).
    await runDueMailIntents();
    expect(outbox).toHaveLength(1);
    const j = await job(jobId);
    expect(j).toMatchObject({ status: "sent", unknownRetried: true });
    expect([a, b].filter((x) => x === "unknown" || x === 1)).toHaveLength(1);
    // Delivered again later: stale.
    expect(await runMailIntent(payload)).toBe("stale");
    // A second cut-off after the one unknown retry ends as failed (no more resends).
    await db.doc(`mailJobs/${jobId}`).update({ status: "sending", leaseId: "L2", leaseExpiresAt: past(), ...newIntent(j.intentGen, "lease_check", Date.now() - 1, "L2") });
    expect((await recoverExpiredLease(jobId, { leaseId: "L2" })).outcome).toBe("failed");
    expect((await job(jobId)).status).toBe("failed");
    expect(outbox).toHaveLength(1);
  });

  it("lease check of another lease (the job was re-leased) does nothing", async () => {
    const jobId = await oneJob();
    await db.doc(`mailJobs/${jobId}`).update({ status: "sending", leaseId: "L9", leaseExpiresAt: past(), ...newIntent(3, "lease_check", Date.now() - 1, "L9") });
    expect(await runMailIntent({ jobId, kind: "lease_check", gen: 4, leaseId: "L1" })).toBe("stale");
    expect((await job(jobId)).status).toBe("sending");
  });

  it("admin [다시 보내기]: gen bumped with an immediate intent and enqueued; an old task arriving late does nothing", async () => {
    const adminUid = await seedActiveAccount("admin", "admin", null);
    useTransport(async () => ({
      async send() {
        throw { responseCode: 550, response: "550 5.1.1 no such user" };
      },
    }));
    const jobId = await oneJob();
    await processJob(jobId);
    expect((await job(jobId)).status).toBe("failed");
    const genBefore = (await job(jobId)).intentGen;
    useJsonTransport();
    tasks.length = 0;
    const res = await adminRetryMailJobDef.handler(fakeRequest({ jobId }, staffToken(adminUid, { totp: true })));
    expect(res).toEqual({ outcome: "sent" });
    const [t] = tasksOf("mail_send");
    expect(t.payload.gen).toBe(genBefore + 1);
    expect(t.id).toBe(taskIdFor(jobId, "mail_send", genBefore + 1));
    // The admin task and an old-generation task arrive late: both no-ops.
    expect(await runMailIntent(t.payload as any)).toBe("stale");
    expect(await runMailIntent({ jobId, kind: "mail_send", gen: genBefore })).toBe("stale");
    expect(outbox).toHaveLength(1);
  });

  it("ALREADY_EXISTS: the doc still carries the intent → gen bumped and enqueued under a new name; outdated → stale", async () => {
    transientTransport();
    const jobId = await oneJob();
    markUsed(taskIdFor(jobId, "mail_send", 2)); // the name was used before (kept ~24h by Cloud Tasks)
    await processJob(jobId);
    const j = await job(jobId);
    expect(j.intent).toMatchObject({ kind: "mail_send", gen: 3 });
    expect(j.intent.scheduledAt).not.toBeNull();
    expect(tasksOf("mail_send").map((t) => t.id)).toEqual([taskIdFor(jobId, "mail_send", 3)]);
    // An outdated intent (gen 2) hitting ALREADY_EXISTS is not bumped again.
    markUsed(taskIdFor(jobId, "mail_send", 2));
    const out = await scheduleIntent(db.doc(`mailJobs/${jobId}`), QUEUE.mail, { kind: "mail_send", gen: 2, runAt: j.intent.runAt, leaseId: null });
    expect(out).toBe("stale");
    expect((await job(jobId)).intent.gen).toBe(3);
  });

  it("enqueue failure: intent stays for the sweep, failures are counted, more than 10 a day raise an alert", async () => {
    transientTransport();
    setTasksFailing(true);
    const jobId = await oneJob();
    await processJob(jobId);
    const j = await job(jobId);
    expect(j.intent).toMatchObject({ kind: "mail_send", scheduledAt: null });
    const date = pacificDate(new Date());
    // lease_check + mail_send both failed.
    expect((await db.doc(`counters/task-enqueue-fail-${date}`).get()).get("count")).toBe(2);
    for (let i = 0; i < ENQUEUE_FAILURE_ALERT_THRESHOLD - 1; i++) await countEnqueueFailure();
    expect((await db.doc(`mailEvents/alert:task_enqueue_failures:${date}`).get()).exists).toBe(true);
    // The nightly sweep runs the leftover intent once it is due.
    setTasksFailing(false);
    useJsonTransport();
    await makeDue(jobId);
    const counts = await runDueMailIntents();
    expect(counts.sent).toBe(1);
    expect(outbox).toHaveLength(1);
  });
});

describe("event trigger and expansion (7.5.1 F)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
    useJsonTransport();
    useFakeTasks();
  });
  afterEach(() => setTaskEnqueuer(null));

  it("rethrows only transient errors; a permanent error is recorded on the event", async () => {
    const ev = await addEvent({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }] });
    await expect(expandEventFromTrigger(ev, async () => Promise.reject(Object.assign(new Error("UNAVAILABLE"), { code: 14 })))).rejects.toThrow();
    expect((await db.doc(`mailEvents/${ev}`).get()).get("status")).toBe("pending");
    await expandEventFromTrigger(ev, async () => Promise.reject(new Error("bad event shape")));
    const e = (await db.doc(`mailEvents/${ev}`).get()).data()!;
    expect(e.status).toBe("error");
    expect(e.errorReason).toContain("bad event shape");
  });

  it("partial re-expansion creates only the missing jobs and keeps sent ones untouched", async () => {
    const ev = await addEvent({ type: "notify_test", to: [{ kind: "address", email: "a@example.com" }, { kind: "address", email: "b@example.com" }] });
    // An earlier run wrote job A (and it was sent) but stopped before the rest; the event is still pending.
    await db.doc(`mailEvents/${ev}`).update({ expansionStartedAt: Timestamp.now() });
    const aId = jobIdFor(ev, "a@example.com");
    await db.doc(`mailJobs/${aId}`).set({ eventId: ev, type: "notify_test", address: "a@example.com", status: "sent", attempts: 1, sentAt: Timestamp.now(), createdAt: Timestamp.now() });
    const out = await expandEvent(ev);
    expect(out.status).toBe("expanded");
    expect((await job(aId))).toMatchObject({ status: "sent", attempts: 1 });
    const b = await job(jobIdFor(ev, "b@example.com"));
    expect(b.status).toBe("queued");
    const e = (await db.doc(`mailEvents/${ev}`).get()).data()!;
    expect(e.status).toBe("expanded");
    expect(e.expansionStartedAt).toBeUndefined();
    // Without the marker (a dedupeKey re-enqueue reset), existing jobs mean "already expanded": nothing added.
    await db.doc(`mailEvents/${ev}`).update({ status: "pending" });
    expect((await expandEvent(ev)).status).toBe("already_expanded");
  });

  it("notBefore: jobs wait with a mail_send intent at that time; the send-time recheck still applies", async () => {
    await seedClaim("c1");
    await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    const { addVerifiedNotifyEmail } = await import("../helpers");
    await addVerifiedNotifyEmail("new-life-evangelism", "leader@example.com");
    const notBefore = Date.now() + 3 * 3600_000;
    const ev = await addEvent({
      type: "approval_request",
      claimId: "c1",
      to: [{ kind: "account", accountId: "new-life-evangelism", holderRound: 1 }],
      data: { claimNo: "2026-0042", stage: "dept", round: 1 },
    });
    await db.doc(`mailEvents/${ev}`).update({ notBefore: Timestamp.fromMillis(notBefore) });
    const [jobId] = (await expandEvent(ev)).jobIds;
    const j = await job(jobId);
    expect(j.nextAttemptAt.toMillis()).toBe(notBefore);
    expect(j.intent).toMatchObject({ kind: "mail_send", gen: 1 });
    expect(j.intent.runAt.toMillis()).toBe(notBefore);
    expect(tasksOf("mail_send")[0].scheduleTime!.getTime()).toBe(notBefore);
    // The immediate trigger does not send it early.
    expect(await processJob(jobId)).toBe("not_leased");
    // By 08:00 the claim moved on: the recheck cancels it.
    await db.doc("claims/c1").update({ status: "chair_review" });
    await makeDue(jobId);
    expect(await runMailIntent(tasksOf("mail_send")[0].payload as any)).toBe("cancelled");
    expect(outbox).toHaveLength(0);
  });
});
