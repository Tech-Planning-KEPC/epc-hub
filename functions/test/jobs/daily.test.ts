// dailyJobs / weeklyJobs tasks and the job runner (design 7.4, 6.4, 6.7, 7.1, 9.x).
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { addDays } from "../../src/shared/time";
import { runJob, ABANDONED_AFTER_MS } from "../../src/jobs/runner";
import {
  adminQueueAlarms,
  checkPendingOverdue,
  credentialOpsStuck,
  DAILY_TASKS,
  initialLoginExpired,
  lastFinanceAlarm,
  mailFailuresSummary,
  staleApprovalReminders,
  stuckScanJobs,
  unregisteredLeaderNotices,
} from "../../src/jobs/daily";
import { unpaidChecksWeekly, weekStart, WEEKLY_TASKS } from "../../src/jobs/weekly";
import { resetEmulators } from "../helpers";
import { ago, ctxAt, DAY, mailEvents, NOW, seedClaim, seedUser } from "./fixtures";

const assignee = (stage: string, accountId: string | null, sinceDaysAgo: number, extra: Record<string, unknown> = {}) => ({
  stage,
  accountId,
  role: null,
  via: "normal",
  redirectedFrom: null,
  since: ago(sinceDaysAgo),
  ...extra,
});

async function seedPayment(id: string, sentOn: string, o: { next?: string; reminders?: number } = {}) {
  await seedClaim(`claim-${id}`, { status: "check_sent" });
  await db.doc(`payments/${id}`).set({
    checkNumber: id.replace(/\D/g, "") || "1",
    status: "sent",
    claimIds: [`claim-${id}`],
    claimNos: ["2026-0001"],
    payee: { nameEn: "GILDONG HONG", delivery: "pickup", mailingAddress: null },
    claimantEmailKey: "hong@example.com",
    totalCents: 12000,
    issuedDate: sentOn,
    sentOn,
    sentAt: Timestamp.now(),
    reminderSchedule: { firstOn: addDays(sentOn, 7), everyDays: 3 },
    nextReminderOn: o.next ?? addDays(sentOn, 7),
    remindersSent: o.reminders ?? 0,
    blocksNewClaimsFrom: addDays(sentOn, 30),
    deposited: null,
    void: null,
  });
}

describe("job runner", () => {
  beforeEach(resetEmulators);

  it("isolates tasks: a failing task is recorded, the others still run, and job_failed is queued once", async () => {
    const order: string[] = [];
    const res = await runJob(
      "dailyJobs",
      [
        { name: "first", run: async () => (order.push("first"), 1) },
        {
          name: "boom",
          run: async () => {
            order.push("boom");
            throw new Error("kaboom");
          },
        },
        { name: "last", run: async () => (order.push("last"), { ok: true }) },
      ],
      { nowMs: NOW },
    );
    expect(order).toEqual(["first", "boom", "last"]);
    expect(res.status).toBe("failed");
    expect(res.counts).toMatchObject({ first: 1, last: { ok: true } });
    expect(res.errors.boom).toBe("kaboom");
    expect(res.runId.startsWith("dailyJobs-")).toBe(true);

    const run = (await db.doc(`jobRuns/${res.runId}`).get()).data()!;
    expect(run).toMatchObject({ job: "dailyJobs", status: "failed", today: "2026-12-15" });
    expect(run.error).toContain("boom: kaboom");
    expect(run.finishedAt).toBeTruthy();
    const failed = await mailEvents("job_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].to).toEqual([{ kind: "admins" }, { kind: "ops" }]);
    expect(failed[0].data).toMatchObject({ job: "dailyJobs" });
  });

  it("a run left in `running` is marked abandoned and alerted once", async () => {
    await db.doc("jobRuns/dailyJobs-old").set({ job: "dailyJobs", status: "running", startedAt: Timestamp.fromMillis(Date.now() - ABANDONED_AFTER_MS - 1000) });
    await db.doc("jobRuns/dailyJobs-fresh").set({ job: "dailyJobs", status: "running", startedAt: Timestamp.now() });
    const r1 = await runJob("dailyJobs", [{ name: "noop", run: async () => 0 }], { nowMs: NOW });
    expect(r1.status).toBe("done");
    expect((await db.doc("jobRuns/dailyJobs-old").get()).get("status")).toBe("abandoned");
    expect((await db.doc("jobRuns/dailyJobs-fresh").get()).get("status")).toBe("running");
    await runJob("dailyJobs", [{ name: "noop", run: async () => 0 }], { nowMs: NOW });
    const failed = await mailEvents("job_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].id).toBe("job_failed:dailyJobs-old");
  });

  it("runs the full daily task list (deposit reminders delegated to payments) and a re-run sends nothing new", async () => {
    // D+7 today and an overdue one (missed run).
    await seedPayment("pay1", "2026-12-08");
    await seedPayment("pay2", "2026-11-20", { next: "2026-12-12", reminders: 3 });
    await seedClaim("rej30", { rejectedDaysAgo: 30 });

    const r1 = await runJob("dailyJobs", DAILY_TASKS, { nowMs: NOW });
    expect(r1.errors).toEqual({});
    expect(r1.status).toBe("done");
    expect(r1.counts.depositReminders).toEqual({ sent: 2 });
    const rem = await mailEvents("deposit_reminder");
    expect(rem.map((e) => e.id).sort()).toEqual(["deposit_reminder:pay1:1", "deposit_reminder:pay2:4"]);
    expect((await db.doc("payments/pay1").get()).get("nextReminderOn")).toBe("2026-12-18");

    const r2 = await runJob("dailyJobs", DAILY_TASKS, { nowMs: NOW });
    expect(r2.status).toBe("done");
    expect(r2.counts.depositReminders).toEqual({ sent: 0 });
    expect(await mailEvents("deposit_reminder")).toHaveLength(2);
    expect(await mailEvents("claim_reject_reminder_30")).toHaveLength(1);
    const runs = await db.collection("jobRuns").where("job", "==", "dailyJobs").get();
    expect(runs.docs.map((d) => d.get("status")).sort()).toEqual(["done", "done"]);
  });
});

describe("daily alarms", () => {
  beforeEach(resetEmulators);

  it("stale approvals: weekly reminder per claim to the assigned account (holderRound), once per week", async () => {
    await seedUser("new-life-evangelism", { holderRound: 3 });
    await seedClaim("s6", { status: "dept_review", assignee: assignee("dept", "new-life-evangelism", 6) });
    await seedClaim("s7", { status: "dept_review", assignee: assignee("dept", "new-life-evangelism", 7) });
    await seedClaim("s15", { status: "chair_review", assignee: assignee("chair", "evangelism-chair", 15) });
    await seedClaim("sq", { status: "chair_review", assignee: assignee("chair", null, 20, { role: "admin_queue" }) });

    expect(await staleApprovalReminders(ctxAt())).toMatchObject({ sent: 2, failed: 0 });
    expect(await staleApprovalReminders(ctxAt())).toMatchObject({ sent: 0 });
    // Days later in the same week: nothing. A week later: one more each.
    expect(await staleApprovalReminders(ctxAt(NOW + 3 * DAY))).toMatchObject({ sent: 1 }); // s6 reaches 9 -> week 1
    expect(await staleApprovalReminders(ctxAt(NOW + 7 * DAY))).toMatchObject({ sent: 2 }); // s7 week 2, s15 week 3
    const ev = await mailEvents("stale_approval_reminder");
    expect(ev).toHaveLength(5);
    const s7 = ev.filter((e) => e.claimId === "s7");
    expect(s7[0].to).toEqual([{ kind: "account", accountId: "new-life-evangelism", holderRound: 3 }]);
    expect(s7.map((e) => e.data.days).sort()).toEqual([14, 7]);
    expect(ev.some((e) => e.claimId === "sq")).toBe(false);
  });

  it("check_pending over 14 days goes to finance once a day", async () => {
    await seedClaim("p14", { status: "check_pending", assignee: assignee("finance", null, 14, { role: "finance" }) });
    await seedClaim("p15", { status: "check_pending", assignee: assignee("finance", null, 15, { role: "finance" }) });
    await seedClaim("p30", { status: "check_pending", assignee: assignee("finance", null, 30, { role: "finance" }) });
    expect(await checkPendingOverdue(ctxAt())).toEqual({ count: 2, sent: true });
    expect(await checkPendingOverdue(ctxAt())).toEqual({ count: 2, sent: false });
    const ev = await mailEvents("check_pending_overdue");
    expect(ev).toHaveLength(1);
    expect(ev[0].to).toEqual([{ kind: "role", role: "finance" }]);
    expect(ev[0].data).toEqual({ count: 2 });
    expect(await checkPendingOverdue(ctxAt(NOW + DAY))).toEqual({ count: 3, sent: true });
  });

  it("admin queue and last-finance alarms: daily, deduped per day", async () => {
    await seedClaim("q0", { status: "chair_review", assignee: assignee("chair", null, 0, { role: "admin_queue" }) });
    await seedClaim("q3", { status: "chair_review", assignee: assignee("chair", null, 3, { role: "admin_queue" }) });
    expect(await adminQueueAlarms(ctxAt())).toMatchObject({ queued: 2, sent: 1 });
    expect(await adminQueueAlarms(ctxAt())).toMatchObject({ sent: 0 });
    expect(await adminQueueAlarms(ctxAt(NOW + DAY))).toMatchObject({ sent: 2 });
    const aq = await mailEvents("admin_queue_entered");
    expect(aq[0].to).toEqual([{ kind: "admins" }, { kind: "ops" }]);

    await db.doc("roles/finance").set({ activeAccounts: 1, openWork: 4 });
    expect(await lastFinanceAlarm(ctxAt())).toMatchObject({ sent: false });
    await db.doc("roles/finance").set({ activeAccounts: 0, openWork: 4 });
    expect(await lastFinanceAlarm(ctxAt())).toMatchObject({ sent: true, openWork: 4 });
    expect(await lastFinanceAlarm(ctxAt())).toMatchObject({ sent: false });
    expect(await lastFinanceAlarm(ctxAt(NOW + DAY))).toMatchObject({ sent: true });
    expect((await mailEvents("last_finance_quarantined"))[0].data).toEqual({ openWork: 4 });
  });

  it("unregistered leader notice: per department per day, chair (or ops) with admins in cc", async () => {
    await db.doc("committees/10").set({ code: "10", name: "전도위원회", chairId: "evangelism-chair", active: true, claimable: true });
    await db.doc("departments/10.1").set({ code: "10.1", committeeCode: "10", name: "새생명전도부", leaderId: "new-life-evangelism", redirect: null, redirectVersion: 0, active: true, claimable: true });
    await db.doc("departments/10.2").set({ code: "10.2", committeeCode: "10", name: "훈련지원부", leaderId: "training-support", redirect: null, redirectVersion: 0, active: true, claimable: true });
    await seedUser("new-life-evangelism", { status: "unregistered" });
    await seedUser("training-support");
    await seedUser("evangelism-chair", { accountType: "chair", holderRound: 2 });
    await seedClaim("u1", { status: "dept_review", assignee: assignee("dept", "new-life-evangelism", 2) });
    await seedClaim("u2", { status: "dept_review", assignee: assignee("dept", "new-life-evangelism", 1) });
    await seedClaim("u3", { status: "dept_review", departmentCode: "10.2", assignee: assignee("dept", "training-support", 1) });

    expect(await unregisteredLeaderNotices(ctxAt())).toMatchObject({ sent: 1 });
    expect(await unregisteredLeaderNotices(ctxAt())).toMatchObject({ sent: 0 });
    const ev = await mailEvents("unregistered_leader_pending");
    expect(ev).toHaveLength(1);
    expect(ev[0].id).toBe("unregistered_leader:10.1:2026-12-15");
    expect(ev[0].to).toEqual([{ kind: "account", accountId: "evangelism-chair", holderRound: 2 }]);
    expect(ev[0].cc).toEqual([{ kind: "admins" }]);
    expect(ev[0].data).toMatchObject({ deptCode: "10.1", count: 2 });
  });

  it("stuck credential ops, initial-login expiry digest, mail failures summary", async () => {
    const op = (id: string, o: Record<string, unknown>) => db.doc(`credentialOps/${id}`).set({ opId: id, attempts: [], ...o });
    await op("open-old", { status: "open", needsCleanup: true, expiresAt: Timestamp.fromMillis(NOW - 3 * 3600_000) });
    await op("open-new", { status: "open", needsCleanup: true, expiresAt: Timestamp.fromMillis(NOW + 600_000) });
    await op("cleanup-recent", { status: "expired", needsCleanup: true, expiresAt: ago(3) });
    await op("cleanup-stuck", { status: "done", needsCleanup: true, expiresAt: ago(9) });
    await op("clean", { status: "done", needsCleanup: false, expiresAt: ago(20) });
    expect(await credentialOpsStuck(ctxAt())).toEqual({ count: 2, sent: true });
    expect(await credentialOpsStuck(ctxAt())).toEqual({ count: 2, sent: false });
    expect((await mailEvents("credential_op_stuck"))[0]).toMatchObject({ to: [{ kind: "admins" }], data: { count: 2 } });

    await seedUser("exp", { status: "unregistered", initialLoginUntil: ago(1) });
    await seedUser("locked", { status: "unregistered", initialLoginUntil: Timestamp.fromMillis(NOW + 5 * DAY), failures: 5 });
    await seedUser("fine", { status: "unregistered", initialLoginUntil: Timestamp.fromMillis(NOW + 5 * DAY), failures: 1 });
    await seedUser("active-old", { status: "active", initialLoginUntil: ago(30) });
    expect(await initialLoginExpired(ctxAt())).toEqual({ found: 2, reported: 2 });
    expect(await initialLoginExpired(ctxAt())).toEqual({ found: 2, reported: 0 });
    // Next day: already reported, nothing new.
    expect(await initialLoginExpired(ctxAt(NOW + DAY))).toEqual({ found: 2, reported: 0 });
    // A reissue (new window) that expires again is reported again.
    await db.doc("users/exp").update({ initialLoginUntil: Timestamp.fromMillis(NOW + DAY + 3600_000) });
    expect(await initialLoginExpired(ctxAt(NOW + 2 * DAY))).toEqual({ found: 2, reported: 1 });
    const il = await mailEvents("initial_login_expired");
    expect(il.map((e) => e.data.accountIds)).toEqual(expect.arrayContaining([["exp", "locked"], ["exp"]]));

    expect(await mailFailuresSummary(ctxAt())).toEqual({ count: 0, sent: false });
    await db.doc("mailJobs/a").set({ status: "failed", createdAt: Timestamp.now() });
    await db.doc("mailJobs/b").set({ status: "failed", createdAt: Timestamp.now() });
    await db.doc("mailJobs/c").set({ status: "sent", createdAt: Timestamp.now() });
    expect(await mailFailuresSummary(ctxAt())).toEqual({ count: 2, sent: true });
    expect(await mailFailuresSummary(ctxAt())).toEqual({ count: 2, sent: false });
    expect((await mailEvents("mail_failures_summary"))[0].to).toEqual([{ kind: "admins" }, { kind: "ops" }]);
  });

  it("registration escalation (3 days) and expiry (7 days) are delegated to the accounts helpers", async () => {
    const req = (id: string, daysAgo: number, o: Record<string, unknown> = {}) =>
      db.doc(`registrationRequests/${id}`).set({
        kind: "registration",
        source: "initial",
        accountId: `acc-${id}`,
        accountType: "dept",
        scopeCode: "10.1",
        label: id,
        committeeCode: "10",
        approverType: "chair",
        approverAccountId: null,
        holderRound: 1,
        requestNo: 1,
        linkNo: 0,
        status: "pending",
        applicant: null,
        decision: null,
        delivery: null,
        escalatedAt: null,
        linkSentAt: null,
        createdAt: ago(daysAgo, Date.now()),
        updatedAt: ago(daysAgo, Date.now()),
        completedAt: null,
        ...o,
      });
    await req("r4", 4);
    await req("r8", 8, { escalatedAt: ago(5, Date.now()) });
    await req("r1", 1);
    const res = await runJob("dailyJobs", DAILY_TASKS.filter((t) => t.name === "registrations"));
    expect(res.counts.registrations).toEqual({ escalated: 1, expired: 1 });
    expect((await db.doc("registrationRequests/r8").get()).get("status")).toBe("expired");
    expect(await mailEvents("registration_escalated")).toHaveLength(1);
  });

  it("stuck scan jobs older than an hour are processed through duplicates/scan", async () => {
    // A sync job for a claim with no files: processScanJob finishes it as done.
    await seedClaim("sc", { status: "cancelled" });
    await db.doc("scanJobs/old").set({ kind: "sync", claimId: "sc", attempts: 0, status: "queued", createdAt: Timestamp.fromMillis(NOW - 2 * 3600_000) });
    await db.doc("scanJobs/new").set({ kind: "sync", claimId: "sc", attempts: 0, status: "queued", createdAt: Timestamp.fromMillis(NOW - 60_000) });
    expect(await stuckScanJobs(ctxAt())).toEqual({ stuck: 1, processed: 1, stillFailing: 0 });
    expect((await db.doc("scanJobs/old").get()).get("status")).toBe("done");
    expect((await db.doc("scanJobs/new").get()).get("status")).toBe("queued");
  });
});

describe("weeklyJobs", () => {
  beforeEach(resetEmulators);

  it("unpaid checks over 30 days go to finance once per week", async () => {
    expect(weekStart("2026-12-14")).toBe("2026-12-14"); // Monday
    expect(weekStart("2026-12-20")).toBe("2026-12-14"); // Sunday
    expect(weekStart("2026-12-15")).toBe("2026-12-14");
    await seedPayment("pay9", "2026-11-10");
    await seedPayment("pay8", "2026-12-01");
    expect(await unpaidChecksWeekly(ctxAt())).toEqual({ count: 1, sent: true });
    expect(await unpaidChecksWeekly(ctxAt(NOW + DAY))).toEqual({ count: 1, sent: false }); // same week, re-run
    const ev = await mailEvents("unpaid_checks_weekly");
    expect(ev).toHaveLength(1);
    expect(ev[0].to).toEqual([{ kind: "role", role: "finance" }]);
    expect(ev[0].data.items).toEqual([{ checkNumber: "9", claimNos: ["2026-0001"], sentOn: "2026-11-10" }]);
    const r = await runJob("weeklyJobs", WEEKLY_TASKS, { nowMs: NOW + 17 * DAY }); // 2027-01-01: pay8 is now over 30 days too
    expect(r.counts.unpaidChecks).toEqual({ count: 2, sent: true });
  });
});
