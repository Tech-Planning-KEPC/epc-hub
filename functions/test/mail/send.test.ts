import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, Timestamp } from "../../src/lib/firebase";
import { verifyToken } from "../../src/lib/links";
import { expandEvent, jobIdFor } from "../../src/mail/expand";
import { processJob } from "../../src/mail/send";
import { processDueJobs, reclaimExpiredLeases } from "../../src/mail/worker";
import { nextAttemptAfter, nextDay0800Pacific } from "../../src/mail/retry";
import { CC_NOTE, FOOTER } from "../../src/mail/layout";
import { PATHS } from "../../src/shared/urls";
import { pacificDate } from "../../src/shared/time";
import { addVerifiedNotifyEmail, resetEmulators, seedActiveAccount } from "../helpers";
import { addEvent, BASE, outbox, seedClaim, seedSettings, tokenFrom, useJsonTransport, useTransport } from "./setup";

async function eventToJobs(ev: Parameters<typeof addEvent>[0]) {
  const id = await addEvent(ev);
  const out = await expandEvent(id);
  return { id, jobIds: out.jobIds };
}
const job = async (id: string) => (await db.doc(`mailJobs/${id}`).get()).data() as any;

describe("mail sending (7.2 step 3-4)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
    useJsonTransport();
    process.env.MAIL_MODE = "sandbox";
  });
  afterEach(() => {
    process.env.MAIL_MODE = "sandbox";
  });

  it("sandbox: every mail goes to the fixed sandbox inbox with the original recipient in the subject", async () => {
    const { jobIds } = await eventToJobs({ type: "notify_email_code", to: [{ kind: "address", email: "x@example.com" }], data: { code: "123456", minutes: 15, accountId: "a" } });
    expect(await processJob(jobIds[0])).toBe("sent");
    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toBe("tech-planning@kepc.org");
    expect(outbox[0].subject).toContain("x@example.com");
    expect(outbox[0].text).toContain("123456");
    expect(outbox[0].text).toContain(FOOTER);
    expect(outbox[0].sender.secretVersion).toBe(1);
    const j = await job(jobIds[0]);
    expect(j.status).toBe("sent");
    expect(j.leaseId).toBeNull();
    expect((await db.doc(`counters/mail-sent-${pacificDate(new Date())}`).get()).get("count")).toBe(1);
    // Already sent: a second call does nothing.
    expect(await processJob(jobIds[0])).toBe("not_leased");
    expect(outbox).toHaveLength(1);
  });

  it("keeps a historic approver notice independent of a cancelled approval request and sends it only once", async () => {
    await seedActiveAccount("dept-a", "dept", "10.1");
    await addVerifiedNotifyEmail("dept-a", "leader@example.com");
    await seedClaim("c1", { status: "dept_review", round: 3 });
    const to = [{ kind: "account" as const, accountId: "dept-a", holderRound: 1 }];
    const request = await eventToJobs({ type: "approval_request", claimId: "c1", to, data: { claimNo: "2026-0042", stage: "dept", round: 2 } });
    const notice = await eventToJobs({ type: "approved_claim_resubmitted", claimId: "c1", to, data: { claimNo: "2026-0042", round: 1 } });
    expect(await processJob(request.jobIds[0])).toBe("cancelled");
    expect(await processJob(notice.jobIds[0])).toBe("sent");
    expect(await processJob(notice.jobIds[0])).toBe("not_leased");
    expect(outbox).toHaveLength(1);
    expect(outbox[0].text).toContain("2026-0042");
    expect(outbox[0].text).not.toContain("#t=");
    expect(outbox[0].text).not.toContain(PATHS.approverClaim("c1"));
  });

  it("records holder_changed if the historical approver changes between expansion and sending", async () => {
    await seedActiveAccount("dept-a", "dept", "10.1");
    await addVerifiedNotifyEmail("dept-a", "leader@example.com");
    const to = [{ kind: "account" as const, accountId: "dept-a", holderRound: 1 }];
    const notice = await eventToJobs({ type: "approved_claim_withdrawn", claimId: "c1", to, data: { claimNo: "2026-0042", round: 1 } });
    await db.doc("users/dept-a").update({ holderRound: 2 });
    expect(await processJob(notice.jobIds[0])).toBe("cancelled");
    expect((await db.doc(`mailEvents/${notice.id}`).get()).data()).toMatchObject({ status: "no_recipient", reason: "holder_changed" });
    expect(outbox).toHaveLength(0);
    const beforeExpansion = await eventToJobs({ type: "approved_claim_withdrawn", claimId: "c2", to, data: { claimNo: "2026-0043", round: 1 } });
    expect(beforeExpansion.jobIds).toHaveLength(0);
    expect((await db.doc(`mailEvents/${beforeExpansion.id}`).get()).data()).toMatchObject({ status: "no_recipient", reason: "holder_changed" });
  });

  it("live mode sends to the real address", async () => {
    process.env.MAIL_MODE = "live";
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "real@church-mail.org" }], data: { accountId: "a" } });
    await processJob(jobIds[0]);
    expect(outbox[0].to).toBe("real@church-mail.org");
    expect(outbox[0].subject).not.toContain("시험 발송");
  });

  it("live mode does not send to reserved test domains (example.*, .test, .invalid, .localhost)", async () => {
    process.env.MAIL_MODE = "live";
    for (const email of ["a@example.com", "b@e2e.example.com", "c@foo.test", "d@x.invalid", "e@example.org"]) {
      const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email }], data: { accountId: "a" } });
      expect(await processJob(jobIds[0])).toBe("cancelled");
      expect((await db.doc(`mailJobs/${jobIds[0]}`).get()).get("lastError")).toBe("reserved_test_domain");
    }
    expect(outbox).toHaveLength(0);
  });

  it("sandbox mode still delivers reserved-domain jobs to the sandbox inbox", async () => {
    process.env.MAIL_MODE = "sandbox";
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "a@example.com" }], data: { accountId: "a" } });
    expect(await processJob(jobIds[0])).toBe("sent");
    expect(outbox[0].subject).toContain("시험 발송");
  });

  it("claim_rejected: claimant links minted at send time with the agreed payload; cc mail has no claimant links", async () => {
    await seedClaim("c1", { status: "rejected", round: 2, linkVersion: 5, claimant: { email: "me@example.com" } });
    await seedActiveAccount("dept-a", "dept", "10.1");
    await addVerifiedNotifyEmail("dept-a", "leader@example.com");
    const { jobIds } = await eventToJobs({
      type: "claim_rejected",
      claimId: "c1",
      to: [{ kind: "claimant", email: "me@example.com" }],
      cc: [{ kind: "account", accountId: "dept-a", holderRound: 1 }],
      data: { claimNo: "2026-0042", round: 2, stage: "chair", reason: "영수증이 흐립니다", departmentName: "새생명전도부", totalCents: 12345 },
    });
    for (const id of jobIds) await processJob(id);
    const toMail = outbox.find((m) => m.subject.includes("me@example.com"))!;
    const ccMail = outbox.find((m) => m.subject.includes("leader@example.com"))!;
    expect(toMail.text).toContain("$123.45");
    const view = verifyToken(tokenFrom(toMail.text, PATHS.claimView)!, "view")!;
    expect(view).toMatchObject({ p: "view", c: "c1", v: 5 });
    const edit = verifyToken(tokenFrom(toMail.text, PATHS.claimEdit)!, "edit")!;
    expect(edit).toMatchObject({ p: "edit", c: "c1", v: 5, r: 2 });
    expect(edit.exp - Date.now() / 1000).toBeGreaterThan(99 * 86400);
    expect(verifyToken(tokenFrom(toMail.text, PATHS.claimCancel)!, "cancel")).toMatchObject({ c: "c1", r: 2 });

    expect(ccMail.text.startsWith(CC_NOTE)).toBe(true);
    expect(ccMail.text).not.toContain("#t=");
    expect(ccMail.text).toContain(`${BASE}${PATHS.approverClaim("c1")}`);
    // Tokens are never stored.
    const stored = JSON.stringify([(await db.doc(`mailEvents/${(await job(jobIds[0])).eventId}`).get()).data(), await job(jobIds[0])]);
    expect(stored).not.toContain("#t=");
  });

  it("round 10 rejection: no edit link (canRevise), view + cancel only", async () => {
    await seedClaim("c10", { status: "rejected", round: 10 });
    const { jobIds } = await eventToJobs({ type: "claim_rejected", claimId: "c10", to: [{ kind: "claimant", email: "me@example.com" }], data: { claimNo: "x", round: 10, stage: "dept", reason: "다시 확인 필요" } });
    await processJob(jobIds[0]);
    expect(tokenFrom(outbox[0].text, PATHS.claimEdit)).toBeNull();
    expect(tokenFrom(outbox[0].text, PATHS.claimCancel)).not.toBeNull();
  });

  it("check_sent: deposit link bound to the payment, view link per claim", async () => {
    await seedClaim("p-c1", { status: "check_sent", paymentId: "pay1", claimNo: "2026-0001" });
    await seedClaim("p-c2", { status: "check_sent", paymentId: "pay1", claimNo: "2026-0002", linkVersion: 7 });
    await db.doc("payments/pay1").set({ status: "sent", claimIds: ["p-c1", "p-c2"], checkNumber: "10234", totalCents: 24000 });
    const { jobIds } = await eventToJobs({ type: "check_sent", paymentId: "pay1", to: [{ kind: "claimant", email: "me@example.com" }], data: { checkNumber: "10234", totalCents: 24000, claimNos: ["2026-0001", "2026-0002"], delivery: "pickup" } });
    await processJob(jobIds[0]);
    const dep = verifyToken(tokenFrom(outbox[0].text, PATHS.claimDeposit)!, "deposit")!;
    expect(dep).toMatchObject({ p: "deposit", c: "p-c1", v: 2, pay: "pay1" });
    expect(outbox[0].text).toContain("청구 2026-0002 보기");
  });

  it("one-time links come from data.link and are signed at send time", async () => {
    // The send-time recheck (9.14.10 B) needs the approved request with the same approval generation.
    await db.doc("users/a1").set({ accountId: "a1", status: "pending_approval", registrationRequestNo: 3, holderRound: 1 });
    await db.doc("registrationRequests/a1_3").set({ kind: "registration", source: "reactivation", accountId: "a1", status: "approved", requestNo: 3, holderRound: 1, approvalGen: 1 });
    const { jobIds } = await eventToJobs({
      type: "registration_approved",
      to: [{ kind: "address", email: "new@example.com" }],
      data: { accountId: "a1", link: { purpose: "register_complete", path: PATHS.registerComplete, ttlDays: 3, payload: { a: "a1", q: "a1_3", n: 3, g: 1 } } },
    });
    await processJob(jobIds[0]);
    expect(verifyToken(tokenFrom(outbox[0].text, PATHS.registerComplete)!, "register_complete")).toMatchObject({ a: "a1", n: 3, g: 1 });
    // A superseded generation is cancelled before sending.
    await db.doc("registrationRequests/a1_3").update({ approvalGen: 2 });
    const again = await eventToJobs({
      type: "registration_approved",
      to: [{ kind: "address", email: "new@example.com" }],
      data: { accountId: "a1", link: { purpose: "register_complete", path: PATHS.registerComplete, ttlDays: 3, payload: { a: "a1", q: "a1_3", n: 3, g: 1 } } },
    });
    expect(await processJob(again.jobIds[0])).toBe("cancelled");
  });

  it("recheck before send: cancels an approval request no longer assigned, and a reminder for a deposited payment", async () => {
    await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    await addVerifiedNotifyEmail("new-life-evangelism", "leader@example.com");
    await seedClaim("c1");
    const a = await eventToJobs({ type: "approval_request", claimId: "c1", to: [{ kind: "account", accountId: "new-life-evangelism", holderRound: 1 }], data: { claimNo: "x", stage: "dept", round: 1 } });
    const b = await eventToJobs({ type: "approval_request", claimId: "c1", to: [{ kind: "account", accountId: "new-life-evangelism", holderRound: 1 }], data: { claimNo: "x", stage: "dept", round: 1 } });
    expect(await processJob(a.jobIds[0])).toBe("sent");
    await db.doc("claims/c1").update({ status: "chair_review", "assignee.stage": "chair", "assignee.accountId": "evangelism-chair" });
    expect(await processJob(b.jobIds[0])).toBe("cancelled");
    expect((await job(b.jobIds[0])).lastError).toBe("stage_changed");

    await db.doc("payments/pay9").set({ status: "deposited", claimIds: ["c1"] });
    const r = await eventToJobs({ type: "deposit_reminder", paymentId: "pay9", to: [{ kind: "claimant", email: "me@example.com" }], data: { checkNumber: "1", reminderNo: 1 } });
    expect(await processJob(r.jobIds[0])).toBe("cancelled");
    expect(outbox).toHaveLength(1);
  });

  it("recheck: an address removed after expansion is cancelled", async () => {
    await seedActiveAccount("acc", "dept", "10.1");
    await addVerifiedNotifyEmail("acc", "gone@example.com");
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "account", accountId: "acc", holderRound: 1 }], data: { accountId: "acc" } });
    const emails = await db.collection("users/acc/notifyEmails").get();
    await Promise.all(emails.docs.map((d) => d.ref.delete()));
    expect(await processJob(jobIds[0])).toBe("cancelled");
  });

  it("lease: concurrent processing sends once", async () => {
    let calls = 0;
    useTransport(async () => ({
      async send() {
        calls++;
        await new Promise((r) => setTimeout(r, 150));
        return { messageId: "m" };
      },
    }));
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }], data: {} });
    const results = await Promise.all([processJob(jobIds[0]), processJob(jobIds[0]), processJob(jobIds[0])]);
    expect(calls).toBe(1);
    expect(results.filter((r) => r === "sent")).toHaveLength(1);
  });

  it("lease lost: a stale worker cannot overwrite the result after its lease was reclaimed", async () => {
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }], data: {} });
    useTransport(async () => ({
      async send() {
        // Another worker reclaimed the expired lease meanwhile.
        await db.doc(`mailJobs/${jobIds[0]}`).update({ leaseId: "someone-else" });
        return { messageId: "m" };
      },
    }));
    expect(await processJob(jobIds[0])).toBe("lease_lost");
    expect((await job(jobIds[0])).status).toBe("sending");
  });

  it("retry classification and schedule; permanent errors fail at once; retries run out", async () => {
    const errors: any[] = [{ responseCode: 421, response: "421 try later" }];
    useTransport(async () => ({
      async send() {
        throw errors.shift() ?? { code: "ETIMEDOUT" };
      },
    }));
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }], data: {} });
    const t0 = Date.now();
    expect(await processJob(jobIds[0])).toBe("retry");
    let j = await job(jobIds[0]);
    expect(j.lastError).toBe("smtp_421");
    expect(j.nextAttemptAt.toMillis() - t0).toBeGreaterThanOrEqual(5 * 60_000 - 1000);
    // Not due yet: the worker leaves it alone.
    expect(await processJob(jobIds[0])).toBe("not_leased");
    for (let i = 2; i <= 5; i++) {
      await db.doc(`mailJobs/${jobIds[0]}`).update({ nextAttemptAt: Timestamp.fromMillis(Date.now() - 1000) });
      const r = await processDueJobs();
      expect(r[i < 5 ? "retry" : "failed"]).toBe(1);
    }
    j = await job(jobIds[0]);
    expect(j.status).toBe("failed");
    expect(j.attempts).toBe(5);

    useTransport(async () => ({
      async send() {
        throw { responseCode: 550, response: "550 5.1.1 user unknown" };
      },
    }));
    const p = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "nobody@example.com" }], data: {} });
    expect(await processJob(p.jobIds[0])).toBe("failed");
    useTransport(async () => ({
      async send() {
        throw { responseCode: 550, response: "550 5.4.5 Daily user sending quota exceeded" };
      },
    }));
    const q = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "q@example.com" }], data: {} });
    expect(await processJob(q.jobIds[0])).toBe("retry");
  });

  it("schedule: 5m, 30m, 2h, next day 08:00 PT (DST safe)", () => {
    const now = new Date("2026-03-07T23:00:00Z"); // 15:00 PST, next day is DST start
    expect(nextAttemptAfter(1, now)!.getTime() - now.getTime()).toBe(5 * 60_000);
    expect(nextAttemptAfter(2, now)!.getTime() - now.getTime()).toBe(30 * 60_000);
    expect(nextAttemptAfter(3, now)!.getTime() - now.getTime()).toBe(2 * 3600_000);
    expect(nextAttemptAfter(4, now)!.toISOString()).toBe("2026-03-08T15:00:00.000Z"); // 08:00 PDT
    expect(nextDay0800Pacific(new Date("2026-12-01T20:00:00Z")).toISOString()).toBe("2026-12-02T16:00:00.000Z");
    expect(nextAttemptAfter(5, now)).toBeNull();
  });

  it("unknown: an expired `sending` lease is resent once, then failed", async () => {
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }], data: {} });
    const ref = db.doc(`mailJobs/${jobIds[0]}`);
    await ref.update({ status: "sending", leaseId: "dead", leaseExpiresAt: Timestamp.fromMillis(Date.now() - 1000), attempts: 1 });
    expect(await reclaimExpiredLeases()).toBe(1);
    expect((await job(jobIds[0])).status).toBe("unknown");
    // Dies again during the single resend → failed, not resent forever.
    await ref.update({ status: "sending", leaseId: "dead2", leaseExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await reclaimExpiredLeases();
    expect((await job(jobIds[0])).status).toBe("failed");
    expect((await job(jobIds[0])).lastError).toBe("unknown_after_retry");

    const other = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "y@example.com" }], data: {} });
    await db.doc(`mailJobs/${other.jobIds[0]}`).update({ status: "sending", leaseId: "dead", leaseExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await reclaimExpiredLeases();
    const r = await processDueJobs();
    expect(r.sent).toBe(1);
    expect(outbox.map((m) => m.subject).join()).toContain("y@example.com");
  });

  it("missing sender config retries instead of sending", async () => {
    await db.doc("settings/mail").set({ active: null, version: 0 });
    const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }], data: {} });
    expect(await processJob(jobIds[0])).toBe("retry");
    expect((await job(jobIds[0])).lastError).toBe("sender_not_configured");
  });

  it("daily volume: crossing 1,000 enqueues one admin warning", async () => {
    const today = pacificDate(new Date());
    await db.doc(`counters/mail-sent-${today}`).set({ count: 1000 });
    for (const e of ["a@example.com", "b@example.com"]) {
      const { jobIds } = await eventToJobs({ type: "notify_test", to: [{ kind: "address", email: e }], data: {} });
      await processJob(jobIds[0]);
    }
    const warn = await db.doc(`mailEvents/mail_daily_volume:${today}`).get();
    expect(warn.get("type")).toBe("mail_daily_volume_warning");
    expect((await db.doc(`counters/mail-sent-${today}`).get()).get("count")).toBe(1002);
    expect(jobIdFor("e", "a@b.c")).toBe("e__a@b.c");
  });
});
