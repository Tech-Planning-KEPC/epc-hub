// 9.10.2 D7 (1.26): password change with remembered devices — recovery secret lookups, the start session recorded on
// change / admin_set ops and re-judged by the switch (aborted + start_session_ended), continuing with the same
// requestId after a re-auth, the finishedChangeOp window, and the retire of the old login's devices (E).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/mail/contract", () => ({ reexpandNoRecipientEvents: vi.fn(async () => undefined) }));

import { db, FieldValue, Timestamp } from "../../src/lib/firebase";
import { sha256Hex } from "../../src/lib/links";
import { loginEmailFor, requireStaff } from "../../src/lib/session";
import { changePasswordDef, completeCredentialOpDef, getCredentialOpResultDef, resumeCredentialOpDef } from "../../src/accounts/credentialFns";
import { adminSetPasswordsDef } from "../../src/accounts/adminPasswords";
import { adminQuarantineAccountDef } from "../../src/accounts/lifecycle";
import { opIdFor } from "../../src/accounts/credentialOps";
import { authOps } from "../../src/accounts/authOps";
import { rebindDeviceDef, rememberDeviceDef } from "../../src/accounts/rememberFns";
import { addDays, pacificDate } from "../../src/shared/time";
import { fakeRequest, resetEmulators, seedActiveAccount, staffToken } from "../helpers";
import { authAccount, expectReason, noAuthReq, rid, user } from "./util";

const nowSec = () => Math.floor(Date.now() / 1000);
const PW = "a much better pass";
const RSECRET = "recovery-secret-".padEnd(43, "r");
const RHASH = sha256Hex(RSECRET);
const dev = (n: number) => `device-${n}`.padEnd(22, "x");
const secret = (n: number) => `secret-${n}`.padEnd(43, "s");
const req = <T>(data: T, uid: string, authTimeSec: number, totp = false) => fakeRequest(data, staffToken(uid, { authTimeSec, totp }));

async function errOf(p: Promise<unknown>): Promise<Record<string, any>> {
  try {
    await p;
  } catch (e) {
    return { code: (e as any).code, ...((e as any).details ?? {}) };
  }
  throw new Error("expected a rejection");
}

async function remember(uid: string, at: number, n: number) {
  return rememberDeviceDef.handler(
    req({ deviceId: dev(n), secretHash: sha256Hex(secret(n)), requestKey: `rk-${n}-abcdefgh`, lastDay: addDays(pacificDate(new Date(at * 1000)), 90) }, uid, at),
  );
}
const recovery = (data: Record<string, unknown>) => getCredentialOpResultDef.handler(noAuthReq({ recoverySecret: RSECRET, ...data }));
const op = async (opId: string) => (await db.doc(`credentialOps/${opId}`).get()).data() as any;

beforeEach(async () => {
  await resetEmulators();
  await db.doc("settings/features").set({ rememberDevice: "on" });
});
afterEach(() => vi.restoreAllMocks());

describe("password change and remembered devices", () => {
  it("the old login's devices end as password_changed with retiredFor; recovery lookups answer done for 15 minutes", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    await remember(uid, at, 1);
    const requestId = rid();
    const r = await changePasswordDef.handler(req({ requestId, newPassword: PW, recoveryHash: RHASH }, uid, at));
    expect(r.stage).toBe("done");
    const newUid = (await user("dept-a")).authUid;
    // D7: the done answer carries the new login's address (the screen logs in as the new uid without the login id).
    expect(newUid).not.toBe(uid);
    expect((r as { loginEmail?: string }).loginEmail).toBe(loginEmailFor(newUid));
    expect((await db.doc(`authAccounts/${uid}/devices/${dev(1)}`).get()).get("endReason")).toBe("password_changed");
    expect(await authAccount(uid)).toMatchObject({ status: "retired", retiredFor: "password_changed" });
    const e = await errOf(requireStaff(req({}, uid, at)));
    expect(e).toMatchObject({ reason: "login_not_active", retiredFor: "password_changed" });
    const o = await op(r.opId);
    expect(o.startSession).toEqual({ uid, authTime: at });
    expect(o.recoveryHash).toBe(RHASH);
    // Recovery lookups (no sign-in): by opId or by accountId + requestId; state only.
    // Recovery `done` also carries the new login's address; nothing else (no account, op secret or counts).
    expect(await recovery({ opId: r.opId })).toEqual({ state: "done", loginEmail: loginEmailFor(newUid) });
    expect(await recovery({ accountId: "dept-a", requestId })).toEqual({ state: "done", loginEmail: loginEmailFor(newUid) });
    // Without the recovery secret: nothing (wrong secret = unknown; the op-secret form never has the address).
    expect(await getCredentialOpResultDef.handler(noAuthReq({ opId: r.opId, recoverySecret: "wrong-secret-".padEnd(43, "w") }))).toEqual({ state: "unknown" });
    expect(await getCredentialOpResultDef.handler(noAuthReq({ accountId: "dept-a", requestId, recoverySecret: "wrong-secret-".padEnd(43, "w") }))).toEqual({ state: "unknown" });
    expect(await getCredentialOpResultDef.handler(noAuthReq({ opId: r.opId, opSecret: r.opSecret }))).toEqual({ status: "done", done: true });
    // The new login can be remembered (D7 "끝났을 때").
    const at2 = nowSec() - 2;
    await expect(remember(newUid, at2, 2)).resolves.toMatchObject({ authTimeKey: at2 });
    // A later credential transition hides the result.
    await db.doc("users/dept-a").update({ authUid: "uid-later" });
    expect(await recovery({ opId: r.opId })).toEqual({ state: "unknown" });
    await db.doc("users/dept-a").update({ authUid: newUid });
    // After doneAt + 15 minutes: unknown.
    await db.doc(`credentialOps/${r.opId}`).update({ doneAt: Timestamp.fromMillis(Date.now() - 16 * 60_000) });
    expect(await recovery({ opId: r.opId })).toEqual({ state: "unknown" });
  });

  it("finishedChangeOp: done without openAssignments within doneAt + 15 minutes; afterwards the retired login is refused", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    const requestId = rid();
    const r = await changePasswordDef.handler(req({ requestId, newPassword: PW }, uid, at));
    const again = await changePasswordDef.handler(req({ requestId, newPassword: PW }, uid, at));
    const newUid = (await user("dept-a")).authUid;
    expect(again).toEqual({ stage: "done", accountId: "dept-a", opId: r.opId, opSecret: r.opSecret, loginEmail: loginEmailFor(newUid) });
    // A later credential transition: the address of a login that is no longer linked is not given.
    await db.doc("users/dept-a").update({ authUid: "uid-later" });
    expect((await changePasswordDef.handler(req({ requestId, newPassword: PW }, uid, at))).loginEmail).toBeNull();
    await db.doc("users/dept-a").update({ authUid: newUid });
    await db.doc(`credentialOps/${r.opId}`).update({ doneAt: Timestamp.fromMillis(Date.now() - 16 * 60_000) });
    await expectReason(changePasswordDef.handler(req({ requestId, newPassword: PW }, uid, at)), "login_not_active");
  });

  it("recoveryHash is fixed at creation; `open` is answered, but the secret alone cannot continue the change", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    const requestId = rid();
    vi.spyOn(authOps, "createLoginUser").mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "auth/internal-error" }));
    await expectReason(changePasswordDef.handler(req({ requestId, newPassword: PW, recoveryHash: RHASH }, uid, at)), "auth_create_failed");
    const opId = opIdFor("change", "dept-a", requestId);
    expect(await recovery({ opId })).toEqual({ state: "open" });
    // A resend with another hash does not replace the first one.
    const other = "other-secret-".padEnd(43, "o");
    vi.spyOn(authOps, "createLoginUser").mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "auth/internal-error" }));
    await expectReason(changePasswordDef.handler(req({ requestId, newPassword: PW, recoveryHash: sha256Hex(other) }, uid, at)), "auth_create_failed");
    expect((await op(opId)).recoveryHash).toBe(RHASH);
    expect(await getCredentialOpResultDef.handler(noAuthReq({ opId, recoverySecret: other }))).toEqual({ state: "unknown" });
    // Continuing needs the start rights again (a staff session with a recent sign-in), not the recovery secret.
    await expectReason(resumeCredentialOpDef.handler(noAuthReq({ requestId, evidence: { kind: "change" }, newPassword: PW })), "unauthenticated");
    // Expired op: unknown.
    await db.doc(`credentialOps/${opId}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    expect(await recovery({ opId })).toEqual({ state: "unknown" });
  });

  it("continuing with the same requestId after the 5-minute window and a re-auth (rebind) finishes; startSession is rewritten", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 120;
    await remember(uid, at, 1);
    const requestId = rid();
    vi.spyOn(authOps, "createLoginUser").mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "auth/internal-error" }));
    await expectReason(changePasswordDef.handler(req({ requestId, newPassword: PW, recoveryHash: RHASH }, uid, at)), "auth_create_failed");
    const opId = opIdFor("change", "dept-a", requestId);
    expect((await op(opId)).startSession).toEqual({ uid, authTime: at });
    // Re-auth on the remembered device: the rebind ends the previous key, so the recorded start session is over.
    const at2 = nowSec() - 3;
    await rebindDeviceDef.handler(req({ deviceId: dev(1), secret: secret(1), fromAuthTime: at }, uid, at2));
    await expectReason(requireStaff(req({}, uid, at)), "session_released");
    const r = await resumeCredentialOpDef.handler(req({ requestId, evidence: { kind: "change" }, newPassword: PW, recoveryHash: RHASH }, uid, at2));
    expect(r.stage).toBe("done");
    expect((await op(opId)).startSession).toEqual({ uid, authTime: at2 });
    expect((await user("dept-a")).authUid).not.toBe(uid);
  });

  it("the start session ends before the switch: the op is aborted (committed), start_session_ended, recovery says aborted", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    const requestId = rid();
    const real = authOps.createLoginUser.bind(authOps);
    // While the new Auth user is created, "log out of every device" commits on the old login.
    vi.spyOn(authOps, "createLoginUser").mockImplementationOnce(async (...args: Parameters<typeof authOps.createLoginUser>) => {
      await db.doc(`authAccounts/${uid}`).update({ sessionsEndedAt: FieldValue.serverTimestamp() });
      return real(...args);
    });
    const e = await errOf(changePasswordDef.handler(req({ requestId, newPassword: PW, recoveryHash: RHASH }, uid, at)));
    expect(e.reason).toBe("start_session_ended");
    const opId = opIdFor("change", "dept-a", requestId);
    const o = await op(opId);
    expect(o).toMatchObject({ status: "aborted", abortReason: "start_session_ended", winnerUid: null });
    expect(o.attempts.map((a: any) => a.status)).toEqual(["lost"]);
    const u = await user("dept-a");
    expect(u.authUid).toBe(uid);
    expect(u.credentialControl.opId).toBeNull();
    expect((await authAccount(uid)).status).toBe("active");
    expect(await recovery({ opId })).toEqual({ state: "aborted" });
    // The same requestId from a new session answers the same code; a new requestId works.
    const fresh = nowSec() + 3;
    await expectReason(changePasswordDef.handler(req({ requestId, newPassword: PW }, uid, fresh)), "start_session_ended");
    await expect(changePasswordDef.handler(req({ requestId: rid(), newPassword: PW }, uid, fresh))).resolves.toMatchObject({ stage: "done" });
    // Recovery: aborted for 15 minutes after abortedAt, then unknown.
    await db.doc(`credentialOps/${opId}`).update({ abortedAt: Timestamp.fromMillis(Date.now() - 16 * 60_000) });
    expect(await recovery({ opId })).toEqual({ state: "unknown" });
  });

  it("the start login is retired by a quarantine during the change: the op is aborted (not left open until expiresAt)", async () => {
    const admin = await seedActiveAccount("admin", "admin", null, { uid: "uid-admin" });
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    const requestId = rid();
    const real = authOps.createLoginUser.bind(authOps);
    // While the new Auth user of the change is created, an admin quarantines the account (epoch + 1, opId null, the
    // start login retired). assertState (login_changed) and op_superseded would fail; D7 closes the op first.
    vi.spyOn(authOps, "createLoginUser").mockImplementationOnce(async (...args: Parameters<typeof authOps.createLoginUser>) => {
      await adminQuarantineAccountDef.handler(req({ accountId: "dept-a", reason: "suspicious login" }, admin, nowSec() - 5, true));
      return real(...args);
    });
    const e = await errOf(changePasswordDef.handler(req({ requestId, newPassword: PW, recoveryHash: RHASH }, uid, at)));
    expect(e.reason).toBe("start_session_ended");
    const opId = opIdFor("change", "dept-a", requestId);
    const o = await op(opId);
    expect(o).toMatchObject({ status: "aborted", abortReason: "start_session_ended", winnerUid: null });
    expect(o.attempts.map((a: any) => a.status)).toEqual(["lost"]);
    const u = await user("dept-a");
    expect(u.authUid).toBeNull();
    expect(u.credentialControl.opId).toBeNull();
    expect(await authAccount(uid)).toMatchObject({ status: "retired", retiredFor: "account_ended" });
    expect(await recovery({ opId })).toEqual({ state: "aborted" });
  });

  it("direct completion (completeCredentialOp, change evidence) needs a valid session of the start uid", async () => {
    const uid = await seedActiveAccount("dept-a", "dept", "10.1");
    const at = nowSec() - 30;
    const requestId = rid();
    vi.spyOn(authOps, "createLoginUser").mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "auth/internal-error" }));
    await expectReason(changePasswordDef.handler(req({ requestId, newPassword: PW }, uid, at)), "auth_create_failed");
    const opId = opIdFor("change", "dept-a", requestId);
    await db.doc(`authAccounts/${uid}`).update({ sessionsEndedAt: Timestamp.fromMillis(Date.now()) });
    await expectReason(completeCredentialOpDef.handler(req({ opId, attemptNo: 1, evidence: { kind: "change" } }, uid, at)), "session_released");
    // A valid later session goes through to the switch checks (this attempt was never confirmed).
    await expectReason(completeCredentialOpDef.handler(req({ opId, attemptNo: 1, evidence: { kind: "change" } }, uid, nowSec() + 3)), "attempt_not_confirmed");
  });

  it("admin_set: the requesting admin's session ends during the op -> aborted, the target keeps its login", async () => {
    const admin = await seedActiveAccount("admin", "admin", null, { uid: "uid-admin" });
    const target = await seedActiveAccount("finance", "finance", null);
    const at = nowSec() - 30;
    const real = authOps.createLoginUser.bind(authOps);
    vi.spyOn(authOps, "createLoginUser").mockImplementationOnce(async (...args: Parameters<typeof authOps.createLoginUser>) => {
      await db.doc(`authAccounts/${admin}`).update({ sessionsEndedAt: FieldValue.serverTimestamp() });
      return real(...args);
    });
    const r = await adminSetPasswordsDef.handler(req({ accountIds: ["finance"], mode: "custom", password: "river stone 42", requestId: rid() }, admin, at, true));
    expect(r.results[0].outcome).not.toBe("success");
    expect((await user("finance")).authUid).toBe(target);
    const ops = await db.collection("credentialOps").where("kind", "==", "admin_set").get();
    expect(ops.docs[0].data()).toMatchObject({ status: "aborted", startSession: { uid: admin, authTime: at } });
  });

  it("admin change with TOTP enrollment: completeAdminOp re-judges the start session (aborted when it ended)", async () => {
    const uid = await seedActiveAccount("admin", "admin", null, { uid: "uid-admin" });
    const at = nowSec() - 30;
    const r = await changePasswordDef.handler(req({ requestId: rid(), newPassword: PW }, uid, at, true));
    expect(r.stage).toBe("enroll_totp");
    await db.doc(`authAccounts/${uid}`).update({ sessionsEndedAt: Timestamp.fromMillis(Date.now()) });
    vi.spyOn(authOps, "hasTotp").mockResolvedValue(true);
    const er = r as Extract<typeof r, { stage: "enroll_totp" }>;
    const e = await errOf(completeCredentialOpDef.handler(req({ opId: er.opId, attemptNo: er.attemptNo }, er.uid, nowSec(), true)));
    expect(e.reason).toBe("start_session_ended");
    expect((await op(er.opId)).status).toBe("aborted");
    expect((await authAccount(er.uid)).status).toBe("abandoned");
    expect((await user("admin")).authUid).toBe(uid);
  });
});
