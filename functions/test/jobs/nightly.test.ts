// nightlySweep (00:05 PT) and the 7.5.1 C alerts checked by dailyJobs (design.md 7.5, 7.5.1 C/D).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { logger } from "firebase-functions/v2";
import { db, Timestamp } from "../../src/lib/firebase";
import { newIntent, setTaskEnqueuer } from "../../src/lib/tasks";
import { ALERT_LABEL } from "../../src/lib/opsAlert";
import { expandEvent } from "../../src/mail/expand";
import { processRedirectMove, setLeaderRedirectDef } from "../../src/claims/redirect";
import { NIGHTLY_TASKS } from "../../src/jobs/nightly";
import { DAILY_TASKS } from "../../src/jobs/daily";
import { mailWaitingCheck, nightlySweepCheck, taskEnqueueFailuresCheck } from "../../src/jobs/alerts";
import { runJob } from "../../src/jobs/runner";
import { addDays, pacificDate } from "../../src/shared/time";
import { addVerifiedNotifyEmail, resetEmulators } from "../helpers";
import { useFakeTasks } from "../tasks";
import { addEvent, seedClaim, seedSettings, useJsonTransport } from "../mail/setup";
import { as, getClaim, makeClaim, seedOrg } from "../claims/fixtures";

const job = async (id: string) => (await db.doc(`mailJobs/${id}`).get()).data() as any;
const past = (ms = 1000) => Timestamp.fromMillis(Date.now() - ms);
const ctxNow = () => ({ nowMs: Date.now(), today: pacificDate(new Date()) });
const alertEvent = (kind: string, key: string) => db.doc(`mailEvents/alert:${kind}:${key}`).get();

async function jobFor(email: string, type = "notify_test") {
  const ev = await addEvent({ type, to: [{ kind: "address", email }], data: { accountId: "a" } });
  const [id] = (await expandEvent(ev)).jobIds;
  return id;
}

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
  await seedSettings();
  useJsonTransport();
  useFakeTasks();
});
afterEach(() => setTaskEnqueuer(null));

describe("nightlySweep (7.5.1 C)", () => {
  it("covers every mail and redirect category and records a jobRuns run", async () => {
    // --- mail ---
    // 1. an event the trigger never expanded
    const unexpanded = await addEvent({ type: "notify_test", to: [{ kind: "address", email: "late@example.com" }], data: {} });
    await db.doc(`mailEvents/${unexpanded}`).update({ createdAt: past(10 * 60_000) });
    // 2. a no_recipient approval request whose account has an address now (and is still the assignee)
    await seedClaim("cNR", {
      assignee: { stage: "dept", accountId: "literature", role: null, via: "normal", redirectedFrom: null, since: Timestamp.now() },
      currentAssigneeIds: ["literature"],
    });
    const nr = await addEvent({ type: "approval_request", claimId: "cNR", to: [{ kind: "account", accountId: "literature", holderRound: 1 }], data: { claimNo: "2026-0042", stage: "dept", round: 1 } });
    expect((await expandEvent(nr)).status).toBe("no_recipient");
    await addVerifiedNotifyEmail("literature", "lit@example.com");
    // 3. due queued / retry / unknown jobs
    const queued = await jobFor("queued@example.com");
    const retry = await jobFor("retry@example.com");
    await db.doc(`mailJobs/${retry}`).update({ status: "retry", attempts: 1, nextAttemptAt: past() });
    const unknown = await jobFor("unknown@example.com");
    await db.doc(`mailJobs/${unknown}`).update({ status: "unknown", unknownRetried: true, attempts: 1, nextAttemptAt: past() });
    // 4. a sending job whose lease expired (function died)
    const crashed = await jobFor("crashed@example.com");
    await db.doc(`mailJobs/${crashed}`).update({ status: "sending", leaseId: "LX", leaseExpiresAt: past(60_000), attempts: 1, ...newIntent(0, "lease_check", Date.now() - 1000, "LX") });
    // 5. a leftover intent (its task was never enqueued)
    const leftover = await jobFor("leftover@example.com");
    await db.doc(`mailJobs/${leftover}`).update({ status: "retry", attempts: 2, nextAttemptAt: past(), ...newIntent(2, "mail_send", Date.now() - 1000) });

    // --- redirect ---
    // an unfinished move (10.1 vacancy → 10.3), interrupted after one of two claims
    const w1 = await makeClaim("10.1");
    const w2 = await makeClaim("10.1");
    const mv = await setLeaderRedirectDef.handler(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.3", reason: "부장 미선출 상태" }));
    await processRedirectMove(mv.moveId!, { maxClaims: 1 });
    // ...and its resume task never ran (enqueue failed): by midnight the op is old and its intent overdue.
    await db.doc(`redirectMoves/${mv.moveId}`).update({ createdAt: past(3600_000), "intent.runAt": past() });
    // an expired delegation (10.2 → 10.3) whose move already ran
    const d = await makeClaim("10.2");
    const dg = await setLeaderRedirectDef.handler(as(u.evChair, { deptCode: "10.2", toDeptCode: "10.3", reason: "부장 출장 중", endsOn: pacificDate(new Date()) }));
    await processRedirectMove(dg.moveId!);
    expect((await getClaim(d)).assignee.accountId).toBe("literature");
    await db.doc("departments/10.2").update({ "redirect.endsAt": past(), "redirect.endsOn": addDays(pacificDate(new Date()), -1) });

    const r = await runJob("nightlySweep", NIGHTLY_TASKS);
    expect(r.errors).toEqual({});
    expect(r.status).toBe("done");
    const run = (await db.doc(`jobRuns/${r.runId}`).get()).data()!;
    expect(run).toMatchObject({ job: "nightlySweep", status: "done", today: pacificDate(new Date()) });

    // mail results
    expect((await db.doc(`mailEvents/${unexpanded}`).get()).get("status")).toBe("expanded");
    const nrJobs = await db.collection("mailJobs").where("eventId", "==", nr).get();
    expect(nrJobs.docs.map((x) => x.get("status"))).toEqual(["sent"]);
    for (const id of [queued, retry, unknown, leftover]) expect((await job(id)).status).toBe("sent");
    expect(await job(crashed)).toMatchObject({ status: "sent", unknownRetried: true });
    const mail = r.counts.mail as any;
    expect(mail.reclaimed).toBe(1);
    expect(mail.noRecipient.reexpandedAccounts).toBe(1);
    expect(mail.intents.sent).toBeGreaterThanOrEqual(1);

    // redirect results
    expect((r.counts.redirectOps as any).moves).toBeGreaterThanOrEqual(0);
    for (const id of [w1, w2]) expect((await getClaim(id)).assignee.accountId).toBe("literature");
    expect((await db.doc(`redirectMoves/${mv.moveId}`).get()).get("status")).toBe("done");
    expect((r.counts.redirectExpiry as any).expired).toBe(1);
    expect((await db.doc("departments/10.2").get()).get("redirect")).toBeNull();
    expect((await getClaim(d)).assignee.accountId).toBe("training-support");
  });

  it("releases a redirect whose target can no longer process (with return)", async () => {
    const c = await makeClaim("10.2");
    const dg = await setLeaderRedirectDef.handler(as(u.evChair, { deptCode: "10.2", toDeptCode: "10.3", reason: "부장 출장 중" }));
    await processRedirectMove(dg.moveId!);
    await db.doc(`authAccounts/${u.literature}`).update({ mustChange: true, mustChangeUntil: Timestamp.fromMillis(Date.now() + 86_400_000) });
    const r = await runJob("nightlySweep", NIGHTLY_TASKS);
    expect((r.counts.redirectExpiry as any).targetUnavailable).toBe(1);
    expect((await getClaim(c)).assignee.accountId).toBe("training-support");
  });

  it("enqueues a single daily digest only while the outage generation is active", async () => {
    const ctx = ctxNow();
    const reminder = NIGHTLY_TASKS.find((task) => task.name === "signatureOutageReminder")!;
    const mode = db.doc("settings/signature");
    expect(await reminder.run(ctx)).toEqual({ enqueued: false });
    await mode.set({ mode: "outage", generation: 4, outageStartedAt: Timestamp.fromMillis(ctx.nowMs), unsignedApprovals: 3 });
    expect(await reminder.run(ctx)).toEqual({ enqueued: true });
    expect(await reminder.run(ctx)).toEqual({ enqueued: false });
    const event = (await db.collection("mailEvents").where("type", "==", "signature_outage_reminder").get()).docs[0];
    expect(event.get("data")).toMatchObject({ generation: 4, days: 1, unsignedApprovals: 3 });
    await mode.update({ mode: "required", generation: 5 });
    expect(await reminder.run(ctx)).toEqual({ enqueued: false });
  });

  it("dailyJobs no longer releases expired delegations (moved to nightlySweep)", () => {
    expect(DAILY_TASKS.map((t) => t.name)).not.toContain("expireRedirects");
    expect(DAILY_TASKS.map((t) => t.name)).toEqual(expect.arrayContaining(["nightlySweepCheck", "taskEnqueueFailures", "mailWaiting"]));
    expect(NIGHTLY_TASKS.map((t) => t.name)).toEqual(["redirectOps", "redirectExpiry", "signatureOutageReminder", "mail", "mailWaiting", "rememberDevice", "liveRelease"]);
  });
});

describe("alerts (7.5.1 C)", () => {
  it("dailyJobs alerts when last night's nightlySweep did not finish; once per day", async () => {
    const ctx = ctxNow();
    const err = vi.spyOn(logger, "error");
    expect(await nightlySweepCheck(ctx)).toMatchObject({ ok: false, runs: 0, alerted: true });
    expect((await alertEvent("nightly_sweep_missing", ctx.today)).exists).toBe(true);
    expect(await nightlySweepCheck(ctx)).toMatchObject({ ok: false, alerted: false });
    // The structured log line carries the fixed alert label (log-based alert in Cloud Monitoring).
    const call = err.mock.calls.find((c) => String(c[0]).includes("nightly_sweep_missing"))!;
    expect(call[1]).toMatchObject({ alert: ALERT_LABEL, alertKind: "nightly_sweep_missing", "logging.googleapis.com/labels": { alert: ALERT_LABEL } });
    err.mockRestore();
    await runJob("nightlySweep", [{ name: "noop", run: async () => 0 }]);
    expect(await nightlySweepCheck(ctx)).toMatchObject({ ok: true });
  });

  it("a failed nightlySweep run also counts as missing", async () => {
    await runJob("nightlySweep", [{ name: "boom", run: async () => Promise.reject(new Error("x")) }]);
    expect(await nightlySweepCheck(ctxNow())).toMatchObject({ ok: false, runs: 1 });
  });

  it("more than 10 enqueue failures in a day → alert", async () => {
    const ctx = ctxNow();
    const y = addDays(ctx.today, -1);
    await db.doc(`counters/task-enqueue-fail-${y}`).set({ count: 11 });
    await db.doc(`counters/task-enqueue-fail-${ctx.today}`).set({ count: 10 });
    expect(await taskEnqueueFailuresCheck(ctx)).toEqual({ [y]: 11, [ctx.today]: 10 });
    expect((await alertEvent("task_enqueue_failures", y)).exists).toBe(true);
    expect((await alertEvent("task_enqueue_failures", ctx.today)).exists).toBe(false);
  });

  it("an approval request / deposit reminder waiting over 6 hours → alert (notBefore counts as the start)", async () => {
    const ctx = ctxNow();
    expect(await mailWaitingCheck(ctx)).toEqual({ waiting: 0 });
    const old = await jobFor("a@example.com", "approval_request");
    await db.doc(`mailJobs/${old}`).update({ createdAt: past(7 * 3600_000), status: "retry" });
    const delayed = await jobFor("b@example.com", "deposit_reminder");
    await db.doc(`mailJobs/${delayed}`).update({ createdAt: past(8 * 3600_000), notBefore: past(3600_000) });
    const other = await jobFor("c@example.com", "notify_test");
    await db.doc(`mailJobs/${other}`).update({ createdAt: past(9 * 3600_000) });
    const r = await mailWaitingCheck(ctx);
    expect(r).toMatchObject({ waiting: 1, alerted: true });
    expect(r.hours).toBeGreaterThanOrEqual(6);
    expect((await alertEvent("mail_waiting", ctx.today)).exists).toBe(true);
  });
});
