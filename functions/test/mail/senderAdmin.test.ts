import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { verifyToken } from "../../src/lib/links";
import { expandEvent } from "../../src/mail/expand";
import { processJob } from "../../src/mail/send";
import {
  adminGetMailSettingsDef,
  adminRevertMailSenderDef,
  adminUpdateMailSenderDef,
  confirmMailSenderChangeDef,
} from "../../src/mail/senderAdmin";
import { adminListMailJobsDef, adminRetryMailJobDef } from "../../src/mail/jobsAdmin";
import { PATHS } from "../../src/shared/urls";
import { addVerifiedNotifyEmail, fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { ACTIVE, addEvent, outbox, secretVersions, seedSettings, tokenFrom, useFakeSecrets, useJsonTransport, useTransport } from "./setup";

const PASSWORD = "abcd efgh ijkl mnop";
let adminUid: string;
let admin2Uid: string;
const asAdmin = (data: unknown, uid = adminUid, opts: { totp?: boolean; authTimeSec?: number } = { totp: true }) =>
  fakeRequest(data, staffToken(uid, opts));

/** Run the pipeline for all pending events (no function triggers in tests). */
async function flushMail() {
  const evs = await db.collection("mailEvents").where("status", "==", "pending").get();
  for (const e of evs.docs) {
    const out = await expandEvent(e.id);
    for (const j of out.jobIds) await processJob(j);
  }
}

async function requestChange(data: Record<string, unknown>, uid = adminUid) {
  const r = await adminUpdateMailSenderDef.handler(asAdmin(data, uid));
  await flushMail();
  const mail = outbox[outbox.length - 1];
  return { ...r, mail, token: tokenFrom(mail.text, PATHS.adminMailConfirm)! };
}

describe("admin mail sender change (7.2)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
    useJsonTransport();
    useFakeSecrets();
    adminUid = await seedActiveAccount("admin", "admin", null);
    admin2Uid = await seedActiveAccount("admin-2", "admin", null);
    await db.doc("settings/admins").set({ accountIds: ["admin", "admin-2"] });
    await addVerifiedNotifyEmail("admin", "admin.me@example.com");
    await addVerifiedNotifyEmail("admin-2", "admin.two@example.com");
  });

  it("requires admin TOTP and recent auth, and only kepc.org addresses", async () => {
    const data = { mode: "alias", fromAddress: "claims@kepc.org", fromName: "지출청구" };
    await expect(adminUpdateMailSenderDef.handler(asAdmin(data, adminUid, {}))).rejects.toThrow(/totp_required/);
    await expect(
      adminUpdateMailSenderDef.handler(asAdmin(data, adminUid, { totp: true, authTimeSec: Math.floor(Date.now() / 1000) - 600 })),
    ).rejects.toThrow(/reauth_required/);
    const fin = await seedActiveAccount("finance", "finance", null);
    await expect(adminUpdateMailSenderDef.handler(fakeRequest(data, staffToken(fin)))).rejects.toThrow(/wrong_account_type/);
    await expect(adminUpdateMailSenderDef.handler(asAdmin({ ...data, fromAddress: "me@gmail.com" }))).rejects.toThrow(/sender_domain_not_allowed/);
    await expect(
      adminUpdateMailSenderDef.handler(asAdmin({ mode: "mailbox", fromAddress: "x@kepc.org", fromName: "n", smtpUser: "x@kepc.org.evil.com", appPassword: PASSWORD })),
    ).rejects.toThrow(/sender_domain_not_allowed/);
  });

  it("mailbox change: password stored only as a new secret version; test mail uses the pending config; confirm applies", async () => {
    const r = await requestChange({ mode: "mailbox", fromAddress: "Claims@kepc.org", fromName: "교회 지출청구", smtpUser: "claims@kepc.org", appPassword: PASSWORD });
    expect(secretVersions).toEqual(["initialpassword1", "abcdefghijklmnop"]);

    let s = (await db.doc("settings/mail").get()).data()!;
    expect(s.active).toEqual(ACTIVE);
    expect(s.pending).toMatchObject({ changeId: r.changeId, baseVersion: 1, config: { smtpUser: "claims@kepc.org", fromAddress: "claims@kepc.org", secretVersion: 2 } });
    expect(s.pending.testStatus).toBe("sent");

    // Test mail went out with the pending sender to the requesting admin's notify email (sandboxed).
    expect(r.mail.sender.secretVersion).toBe(2);
    expect(r.mail.from.address).toBe("claims@kepc.org");
    expect(r.mail.subject).toContain("admin.me@example.com");
    expect(verifyToken(r.token, "mail_sender_confirm")).toMatchObject({ changeId: r.changeId, accountId: "admin", baseVersion: 1 });

    // The password appears nowhere in Firestore data we wrote.
    const dump = JSON.stringify([
      s,
      (await db.collection("auditLogs").get()).docs.map((d) => d.data()),
      (await db.collection("mailEvents").get()).docs.map((d) => d.data()),
      (await db.collection("mailJobs").get()).docs.map((d) => d.data()),
    ]);
    expect(dump).not.toMatch(/abcd ?efgh/);

    // Opening the confirm screen changes nothing.
    const view = await adminGetMailSettingsDef.handler(asAdmin({ token: r.token }));
    expect(view.tokenCheck).toBe("ok");
    expect((await db.doc("settings/mail").get()).get("version")).toBe(1);

    // Another admin cannot apply it.
    await expect(confirmMailSenderChangeDef.handler(asAdmin({ token: r.token }, admin2Uid))).rejects.toThrow(/not_requester/);

    const applied = await confirmMailSenderChangeDef.handler(asAdmin({ token: r.token }));
    expect(applied).toEqual({ applied: true, version: 2 });
    s = (await db.doc("settings/mail").get()).data()!;
    expect(s.active).toMatchObject({ smtpUser: "claims@kepc.org", secretVersion: 2 });
    expect(s.previous).toEqual(ACTIVE);
    expect(s.pending).toBeNull();

    // Single use.
    await expect(confirmMailSenderChangeDef.handler(asAdmin({ token: r.token }))).rejects.toThrow(/change_not_pending/);

    // New mail now uses the active version (no redeploy).
    const ev = await addEvent({ type: "notify_test", to: [{ kind: "address", email: "z@example.com" }], data: {} });
    for (const j of (await expandEvent(ev)).jobIds) await processJob(j);
    expect(outbox[outbox.length - 1].sender.secretVersion).toBe(2);
  });

  it("a newer request invalidates the older link; a concurrent apply (version change) blocks a stale link", async () => {
    const first = await requestChange({ mode: "alias", fromAddress: "a1@kepc.org", fromName: "A" });
    const second = await requestChange({ mode: "alias", fromAddress: "a2@kepc.org", fromName: "B" });
    expect(second.mail.from.address).toBe("a2@kepc.org");
    expect(second.mail.sender.secretVersion).toBe(1); // alias keeps the mailbox and secret version
    await expect(confirmMailSenderChangeDef.handler(asAdmin({ token: first.token }))).rejects.toThrow(/change_not_pending/);

    // Version moved under the pending change (e.g. another change applied) → not applied.
    await db.doc("settings/mail").update({ version: 5 });
    await expect(confirmMailSenderChangeDef.handler(asAdmin({ token: second.token }))).rejects.toThrow(/sender_version_changed/);
    expect((await db.doc("settings/mail").get()).get("active")).toEqual(ACTIVE);
    await expect(confirmMailSenderChangeDef.handler(asAdmin({ token: "garbage-token-value" }))).rejects.toThrow(/link_invalid/);
  });

  it("test mail of a superseded change is cancelled; failure is recorded on the pending change", async () => {
    await adminUpdateMailSenderDef.handler(asAdmin({ mode: "alias", fromAddress: "a1@kepc.org", fromName: "A" }));
    await adminUpdateMailSenderDef.handler(asAdmin({ mode: "alias", fromAddress: "a2@kepc.org", fromName: "B" }));
    useTransport(async () => ({
      async send() {
        throw { responseCode: 535, response: "535 bad credentials" };
      },
    }));
    await flushMail();
    const jobs = (await db.collection("mailJobs").get()).docs.map((d) => d.data());
    expect(jobs.map((j) => j.status).sort()).toEqual(["cancelled", "failed"]);
    expect((await db.doc("settings/mail").get()).get("pending.testStatus")).toBe("failed");
  });

  it("revert goes through the same test-and-confirm procedure", async () => {
    await expect(adminRevertMailSenderDef.handler(asAdmin({}))).rejects.toThrow(/no_previous_sender/);
    const r = await requestChange({ mode: "alias", fromAddress: "a1@kepc.org", fromName: "A" });
    await confirmMailSenderChangeDef.handler(asAdmin({ token: r.token }));
    await adminRevertMailSenderDef.handler(asAdmin({}));
    await flushMail();
    const mail = outbox[outbox.length - 1];
    expect(mail.from.address).toBe(ACTIVE.fromAddress);
    const token = tokenFrom(mail.text, PATHS.adminMailConfirm)!;
    expect((await db.doc("settings/mail").get()).get("active.fromAddress")).toBe("a1@kepc.org");
    await confirmMailSenderChangeDef.handler(asAdmin({ token }));
    const s = (await db.doc("settings/mail").get()).data()!;
    expect(s.active).toEqual(ACTIVE);
    expect(s.version).toBe(3);
    expect((await db.collection("auditLogs").where("action", "==", "mail.sender.apply").get()).size).toBe(2);
  });

  it("refuses when the admin has no verified notify email", async () => {
    const lonely = await seedActiveAccount("admin-3", "admin", null);
    await expect(adminUpdateMailSenderDef.handler(asAdmin({ mode: "alias", fromAddress: "a@kepc.org", fromName: "A" }, lonely))).rejects.toThrow(/no_notify_email/);
  });
});

describe("admin mail job screens", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedSettings();
    useJsonTransport();
    adminUid = await seedActiveAccount("admin", "admin", null);
  });

  it("lists failed jobs and retries one with a fresh schedule", async () => {
    useTransport(async () => ({
      async send() {
        throw { responseCode: 550, response: "550 5.1.1 no such user" };
      },
    }));
    const ev = await addEvent({ type: "notify_test", to: [{ kind: "address", email: "x@example.com" }], data: {} });
    const [jobId] = (await expandEvent(ev)).jobIds;
    await processJob(jobId);

    const list = await adminListMailJobsDef.handler(asAdmin({}));
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ id: jobId, status: "failed", lastError: "smtp_550", address: "x@example.com" });

    useJsonTransport();
    expect(await adminRetryMailJobDef.handler(asAdmin({ jobId }))).toEqual({ outcome: "sent" });
    expect(outbox).toHaveLength(1);
    await expect(adminRetryMailJobDef.handler(asAdmin({ jobId }))).rejects.toThrow(/mail_job_not_failed/);
    expect((await db.collection("auditLogs").where("action", "==", "mail.job.retry").get()).size).toBe(1);

    const fin = await seedActiveAccount("finance", "finance", null);
    await expect(adminListMailJobsDef.handler(fakeRequest({}, staffToken(fin)))).rejects.toThrow(/wrong_account_type/);
  });
});
