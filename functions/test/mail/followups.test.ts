// Phase-2 follow-ups: template variants, code scrubbing, link re-mint at send time, live waiting count,
// re-enqueue idempotency.
import { beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { verifyToken } from "../../src/lib/links";
import { enqueueMail, type NewMailEvent } from "../../src/lib/mailEvents";
import { expandEvent } from "../../src/mail/expand";
import { processJob } from "../../src/mail/send";
import { expandMissedEvents, processDueJobs, reclaimExpiredLeases } from "../../src/mail/worker";
import { template, type TemplateCtx } from "../../src/mail/templates";
import { PATHS } from "../../src/shared/urls";
import { addVerifiedNotifyEmail, resetEmulators, seedActiveAccount } from "../helpers";
import { addEvent, outbox, seedClaim, seedSettings, tokenFrom, useJsonTransport, useTransport } from "./setup";

const job = async (id: string) => (await db.doc(`mailJobs/${id}`).get()).data() as any;
const event = async (id: string) => (await db.doc(`mailEvents/${id}`).get()).data() as any;
const jobsOf = async (eventId: string) => (await db.collection("mailJobs").where("eventId", "==", eventId).get()).docs;
const enqueue = (ev: NewMailEvent) => db.runTransaction(async (tx) => enqueueMail(tx, ev));

function ctx(data: Record<string, unknown>): TemplateCtx {
  return { data, cc: false, base: "https://x.test", claimId: null, links: {}, items: [], depositLink: null, oneTimeLink: null };
}
const textOf = (o: { subject: string; blocks: unknown[] }) => `${o.subject}\n${JSON.stringify(o.blocks)}`;

describe("template variants", () => {
  it("notify_email_code wording follows data.purpose", () => {
    const notify = textOf(template("notify_email_code")(ctx({ code: "111111", accountId: "a1" })));
    const reg = textOf(template("notify_email_code")(ctx({ code: "222222", purpose: "registration" })));
    const rec = textOf(template("notify_email_code")(ctx({ code: "333333", purpose: "recovery", accountId: "a1" })));
    expect(notify).toContain("알림 이메일");
    expect(notify).toContain("111111");
    expect(reg).toContain("담당자 등록");
    expect(rec).toContain("비밀번호 재설정");
    expect(rec).toContain("333333");
    expect(rec).not.toContain("알림 이메일 확인 코드");
  });

  it("notify_email_removed with cause reset, registration_escalated by kind, leader_account_reset", () => {
    expect(textOf(template("notify_email_removed")(ctx({ accountId: "a1", by: "admin", cause: "reset" })))).toContain("알림 수신이 종료되었습니다");
    expect(textOf(template("notify_email_removed")(ctx({ accountId: "a1", by: "admin" })))).toContain("관리자가");
    expect(textOf(template("registration_escalated")(ctx({ accountId: "a1", kind: "password_reset" })))).toContain("비밀번호 재설정 요청");
    expect(textOf(template("registration_escalated")(ctx({ accountId: "a1", kind: "registration" })))).toContain("등록 신청");
    const reset = textOf(template("leader_account_reset")(ctx({ accountId: "new-life-evangelism", label: "새생명전도부 부장", departmentCode: "10.1" })));
    expect(reset).toContain("새생명전도부 부장");
    expect(reset).toContain("미등록");
    expect(reset).toContain("리다이렉트");
    expect(reset).toContain(PATHS.committeeDepartments);
  });

  it("job_failed auth variants; the last-admin one asks for recover-admin now", () => {
    const last = textOf(template("job_failed")(ctx({ job: "auth_email_mismatch_last_admin:admin1", error: "x" })));
    expect(last).toContain("긴급");
    expect(last).toContain("admin1");
    expect(last).toContain("recover-admin");
    const mm = textOf(template("job_failed")(ctx({ job: "auth_email_mismatch:dept-a" })));
    expect(mm).toContain("dept-a");
    expect(mm).not.toContain("recover-admin");
    expect(textOf(template("job_failed")(ctx({ job: "auth_unknown_users" })))).toContain("알 수 없는 로그인 사용자");
    expect(textOf(template("job_failed")(ctx({ job: "cleanupAuthAccounts", error: "boom" })))).toContain("cleanupAuthAccounts");
    expect(textOf(template("job_failed")(ctx({ job: "dailyJobs", error: "boom" })))).toContain("예약 작업 dailyJobs");
  });
});

describe("mail follow-ups (emulator)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
    useJsonTransport();
    process.env.MAIL_MODE = "sandbox";
  });

  it("codes: data.code is removed from the event once its job is sent, never stored on the job, and a later retry is cancelled", async () => {
    const id = await addEvent({ type: "notify_email_code", to: [{ kind: "address", email: "x@example.com" }], data: { code: "482913", minutes: 15, purpose: "recovery" } });
    const { jobIds } = await expandEvent(id);
    expect(JSON.stringify(await job(jobIds[0]))).not.toContain("482913");
    expect(await processJob(jobIds[0])).toBe("sent");
    expect(outbox[0].text).toContain("482913");
    const ev = await event(id);
    expect(ev.data.code).toBeUndefined();
    expect(ev.data.minutes).toBe(15);
    expect(ev.codeScrubbedAt).toBeTruthy();
    expect(JSON.stringify([ev, await job(jobIds[0])])).not.toContain("482913");

    // An admin retry later finds no code and cancels rather than mailing an empty code.
    await db.doc(`mailJobs/${jobIds[0]}`).update({ status: "failed" });
    await db.doc(`mailJobs/${jobIds[0]}`).update({ status: "retry", nextAttemptAt: Timestamp.fromMillis(Date.now() - 1000) });
    expect(await processJob(jobIds[0])).toBe("cancelled");
    expect((await job(jobIds[0])).lastError).toBe("code_scrubbed");
    expect(outbox).toHaveLength(1);
  });

  it("codes: kept while a retry is pending, removed when the job finally fails (also after an unknown lease)", async () => {
    useTransport(async () => ({
      async send() {
        throw { responseCode: 421, response: "421 later" };
      },
    }));
    const id = await addEvent({ type: "claimant_email_code", to: [{ kind: "address", email: "c@example.com" }], data: { code: "123456", minutes: 15 } });
    const { jobIds } = await expandEvent(id);
    expect(await processJob(jobIds[0])).toBe("retry");
    expect((await event(id)).data.code).toBe("123456");
    useTransport(async () => ({
      async send() {
        throw { responseCode: 550, response: "550 5.1.1 unknown" };
      },
    }));
    await db.doc(`mailJobs/${jobIds[0]}`).update({ nextAttemptAt: Timestamp.fromMillis(Date.now() - 1000) });
    expect(await processJob(jobIds[0])).toBe("failed");
    expect((await event(id)).data.code).toBeUndefined();

    // Lease died twice → failed by the reclaimer → code removed.
    const id2 = await addEvent({ type: "claimant_email_code", to: [{ kind: "address", email: "d@example.com" }], data: { code: "654321", minutes: 15 } });
    const j2 = (await expandEvent(id2)).jobIds[0];
    await db.doc(`mailJobs/${j2}`).update({ status: "sending", leaseId: "dead", unknownRetried: true, leaseExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await reclaimExpiredLeases();
    expect((await job(j2)).status).toBe("failed");
    expect((await event(id2)).data.code).toBeUndefined();

    // No recipient at all → event finished, code removed.
    const id3 = await addEvent({ type: "notify_email_code", to: [{ kind: "account", accountId: "nobody", holderRound: 1 }], data: { code: "777777" } });
    expect((await expandEvent(id3)).status).toBe("no_recipient");
    expect((await event(id3)).data.code).toBeUndefined();
  });

  it("codes: with two addresses the code stays until the last job is done", async () => {
    await seedActiveAccount("acc", "dept", "10.1");
    await addVerifiedNotifyEmail("acc", "one@example.com");
    await addVerifiedNotifyEmail("acc", "two@example.com");
    const id = await addEvent({ type: "notify_email_code", to: [{ kind: "account", accountId: "acc", holderRound: 1 }], data: { code: "999000" } });
    const { jobIds } = await expandEvent(id);
    expect(jobIds).toHaveLength(2);
    await processJob(jobIds[0]);
    expect((await event(id)).data.code).toBe("999000");
    await processJob(jobIds[1]);
    expect((await event(id)).data.code).toBeUndefined();
    expect(outbox).toHaveLength(2);
  });

  it("deposit_links_resend: tokens minted from the current claim, purposes no longer valid are dropped", async () => {
    // A claim that reached finance only gets a view link.
    await seedClaim("moved", { status: "finance_review", round: 2, claimNo: "2026-0001" });
    // A claim with a newer round still before finance gets current edit and cancel links.
    await seedClaim("pending", { status: "dept_review", round: 2, linkVersion: 3, claimNo: "2026-0007" });
    // Still rejected, round and linkVersion changed since the request.
    await seedClaim("rej", { status: "rejected", round: 3, linkVersion: 9, claimNo: "2026-0002" });
    // Rejected at round 10: no edit.
    await seedClaim("last", { status: "rejected", round: 10, claimNo: "2026-0003" });
    // Deposit requested but the payment was voided.
    await seedClaim("voided", { status: "check_sent", paymentId: "payV", claimNo: "2026-0004" });
    await db.doc("payments/payV").set({ status: "void_pending", claimIds: ["voided"] });
    // Deposit valid.
    await seedClaim("dep", { status: "check_sent", paymentId: "payS", claimNo: "2026-0005", linkVersion: 4 });
    await db.doc("payments/payS").set({ status: "sent", claimIds: ["dep"] });
    const all = ["view", "edit", "cancel", "deposit"];
    const id = await addEvent({
      type: "deposit_links_resend",
      to: [{ kind: "claimant", email: "me@example.com" }],
      data: {
        items: [
          { claimId: "moved", claimNo: "2026-0001", purposes: ["view", "edit", "cancel"] },
          { claimId: "rej", claimNo: "2026-0002", purposes: ["view", "edit", "cancel"] },
          { claimId: "last", claimNo: "2026-0003", purposes: all },
          { claimId: "voided", claimNo: "2026-0004", purposes: ["view", "deposit"] },
          { claimId: "dep", claimNo: "2026-0005", purposes: ["view", "deposit"] },
          { claimId: "gone", claimNo: "2026-0006", purposes: ["view"] },
          { claimId: "pending", claimNo: "2026-0007", purposes: ["view", "edit", "cancel"] },
        ],
      },
    });
    const { jobIds } = await expandEvent(id);
    expect(await processJob(jobIds[0])).toBe("sent");
    const text = outbox[0].text;
    const section = (no: string) => {
      const start = text.indexOf(`청구 ${no}`);
      const next = text.indexOf("청구 2026-", start + 5);
      return text.slice(start, next < 0 ? undefined : next);
    };
    expect(section("2026-0001")).toContain(PATHS.claimView);
    expect(section("2026-0001")).not.toContain(PATHS.claimEdit);
    expect(section("2026-0001")).not.toContain(PATHS.claimCancel);
    expect(verifyToken(tokenFrom(section("2026-0002"), PATHS.claimEdit)!, "edit")).toMatchObject({ c: "rej", v: 9, r: 3 });
    expect(verifyToken(tokenFrom(section("2026-0002"), PATHS.claimCancel)!, "cancel")).toMatchObject({ c: "rej", v: 9, r: 3 });
    expect(section("2026-0003")).not.toContain(PATHS.claimEdit);
    expect(section("2026-0003")).toContain(PATHS.claimCancel);
    expect(section("2026-0003")).not.toContain(PATHS.claimDeposit);
    expect(section("2026-0004")).not.toContain(PATHS.claimDeposit);
    expect(verifyToken(tokenFrom(section("2026-0005"), PATHS.claimDeposit)!, "deposit")).toMatchObject({ p: "deposit", c: "dep", v: 4, pay: "payS" });
    expect(text).not.toContain("2026-0006");
    expect(verifyToken(tokenFrom(section("2026-0007"), PATHS.claimEdit)!, "edit")).toMatchObject({ c: "pending", v: 3, r: 2 });
    expect(verifyToken(tokenFrom(section("2026-0007"), PATHS.claimCancel)!, "cancel")).toMatchObject({ c: "pending", v: 3, r: 2 });

    // Every claim gone → cancelled.
    const id2 = await addEvent({ type: "deposit_links_resend", to: [{ kind: "claimant", email: "me@example.com" }], data: { items: [{ claimId: "gone", purposes: ["view"] }] } });
    expect(await processJob((await expandEvent(id2)).jobIds[0])).toBe("cancelled");
  });

  it("unregistered_leader_pending: count recomputed at send time; cancelled when resolved or the leader registered", async () => {
    await seedActiveAccount("evangelism-chair", "chair", "10");
    await addVerifiedNotifyEmail("evangelism-chair", "chair@example.com");
    await db.doc("users/new-life-evangelism").set({ accountId: "new-life-evangelism", accountType: "dept", status: "unregistered", holderRound: 1 });
    await db.doc("departments/10.1").set({ code: "10.1", committeeCode: "10", name: "새생명전도부", leaderId: "new-life-evangelism", redirect: null, redirectVersion: 0 });
    await seedClaim("w1");
    await seedClaim("w2");
    // Already approved by someone else (moved on) and one assigned elsewhere: not counted.
    await seedClaim("w3", { status: "chair_review", assignee: { stage: "chair", accountId: "evangelism-chair" } });
    await seedClaim("w4", { assignee: { stage: "dept", accountId: "training-support" } });
    const mk = () =>
      addEvent({
        type: "unregistered_leader_pending",
        claimId: "w1",
        to: [{ kind: "account", accountId: "evangelism-chair", holderRound: 1 }],
        data: { departmentName: "새생명전도부", deptCode: "10.1", count: 5 },
      });
    const a = await expandEvent(await mk());
    expect(await processJob(a.jobIds[0])).toBe("sent");
    expect(outbox[0].text).toContain("2건");
    expect(outbox[0].text).not.toContain("5건");

    // All moved on (e.g. redirect moved them) → cancelled.
    await db.doc("claims/w1").update({ "assignee.accountId": "training-support" });
    await db.doc("claims/w2").update({ status: "cancelled" });
    const b = await expandEvent(await mk());
    expect(await processJob(b.jobIds[0])).toBe("cancelled");
    expect((await job(b.jobIds[0])).lastError).toBe("already_resolved");

    // Leader registered → cancelled even with claims waiting on it.
    await db.doc("claims/w2").update({ status: "dept_review" });
    await db.doc("users/new-life-evangelism").update({ status: "active" });
    const c = await expandEvent(await mk());
    expect(await processJob(c.jobIds[0])).toBe("cancelled");
    expect((await job(c.jobIds[0])).lastError).toBe("leader_registered");
    expect(outbox).toHaveLength(1);
  });

  it("re-enqueue with the same dedupeKey: sent events are not re-expanded, existing jobs never resent", async () => {
    const key = "deposit_reminder:pay1:1";
    await seedClaim("c1", { status: "check_sent", paymentId: "pay1" });
    await db.doc("payments/pay1").set({ status: "sent", claimIds: ["c1"], checkNumber: "1" });
    const base: NewMailEvent = { type: "deposit_reminder", paymentId: "pay1", to: [{ kind: "claimant", email: "me@example.com" }], data: { checkNumber: "1", reminderNo: 1 }, dedupeKey: key };
    const id = await enqueue(base);
    const first = await expandEvent(id);
    expect(first.status).toBe("expanded");
    expect(await processJob(first.jobIds[0])).toBe("sent");

    // Enqueued again (tx.set resets the event to pending), even with an extra recipient.
    await enqueue({ ...base, to: [...base.to, { kind: "claimant", email: "other@example.com" }] });
    expect((await event(id)).status).toBe("pending");
    expect((await expandEvent(id)).status).toBe("already_expanded");
    const ev = await event(id);
    expect(ev.status).toBe("expanded");
    expect(ev.jobCount).toBe(1);
    expect(await jobsOf(id)).toHaveLength(1);
    expect((await job(first.jobIds[0])).status).toBe("sent");
    // The worker path (pending past the grace period) behaves the same, and nothing is due.
    await enqueue(base);
    await db.doc(`mailEvents/${id}`).update({ createdAt: Timestamp.fromMillis(Date.now() - 120_000) });
    await expandMissedEvents();
    expect((await event(id)).status).toBe("expanded");
    expect((await processDueJobs()).sent).toBe(0);
    expect(outbox).toHaveLength(1);

    // Re-enqueue while the job is still retrying: the job is kept as is (not reset, not duplicated).
    useTransport(async () => ({
      async send() {
        throw { responseCode: 421, response: "421 later" };
      },
    }));
    const k2 = "unregistered_leader:10.9:2026-11-29";
    const id2 = await enqueue({ type: "notify_test", to: [{ kind: "address", email: "r@example.com" }], data: {}, dedupeKey: k2 });
    const j = (await expandEvent(id2)).jobIds[0];
    expect(await processJob(j)).toBe("retry");
    const before = await job(j);
    await enqueue({ type: "notify_test", to: [{ kind: "address", email: "r@example.com" }], data: {}, dedupeKey: k2 });
    expect((await expandEvent(id2)).status).toBe("already_expanded");
    const after = await job(j);
    expect(after.status).toBe("retry");
    expect(after.attempts).toBe(before.attempts);
    expect(after.nextAttemptAt.toMillis()).toBe(before.nextAttemptAt.toMillis());

    // A code event re-enqueued after its job was sent: the new code is removed and never mailed.
    useJsonTransport();
    const k3 = "code:test";
    const id3 = await enqueue({ type: "notify_email_code", to: [{ kind: "address", email: "x@example.com" }], data: { code: "111111" }, dedupeKey: k3 });
    await processJob((await expandEvent(id3)).jobIds[0]);
    await enqueue({ type: "notify_email_code", to: [{ kind: "address", email: "x@example.com" }], data: { code: "222222" }, dedupeKey: k3 });
    expect((await expandEvent(id3)).status).toBe("already_expanded");
    expect((await event(id3)).data.code).toBeUndefined();
    expect(outbox.map((m) => m.text).join()).not.toContain("222222");
  });
});
