// 9.11 자격 증명 변경 작업: every password set (registration complete, password change, reset, operator links)
// creates a NEW Auth user per attempt and switches users/{accountId}.authUid to it in one transaction.
//   start (tx)  -> attempt k pending (tx) -> Auth createUser(uid_k) -> confirmed (tx) -> [admin: TOTP enroll] -> switch (tx)
// One op per account (credentialControl.opId), one winner per op, epoch guards against reset/quarantine/suspend.
import { adminTotpOff } from "../lib/env";
import { closeRedirectHistory } from "../claims/redirect";
import type { Department } from "../shared/types";
import type { Transaction } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { LIMITS } from "../shared/constants";
import type { AuthAccount, LeaderRedirect, MailRecipient } from "../shared/types";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, fail, invalid, notFound, precondition } from "../lib/errors";
import { writeAudit } from "../lib/audit";
import { enqueueMail } from "../lib/mailEvents";
import { hmacHex, sha256Hex, verifyToken } from "../lib/links";
import { checkStaffToken, loginEmailFor, requireStaff } from "../lib/session";
import { reexpandNoRecipientEvents } from "../mail/contract";
import {
  ADMINS_RECIPIENT,
  accountRecipient,
  adminsRef,
  attemptUidRef,
  authAccountRef,
  committeeOfScope,
  epochOf,
  financeRef,
  getUserTx,
  holderRef,
  notifyEmailsCol,
  operatorRecoveryRef,
  opRef,
  recoveryRef,
  requestRef,
  requireGoodPassword,
  userRef,
  type CredentialAttempt,
  type CredentialOpDoc,
  type OpKind,
  type RegistrationRequestDoc,
  type UserDoc,
} from "./model";
import { readRoleCounters } from "./revoke";
import { disableRetiredLogin } from "./revoke";
import { authOps } from "./authOps";

// ---------- evidence ----------

export type EvidenceInput = { kind: "registration"; token: string } | { kind: "reset"; token: string } | { kind: "change" };

interface ResolvedEvidence {
  kind: OpKind;
  accountId: string;
  evidenceHash: string;
  ref: CredentialOpDoc["ref"];
  epoch: number;
  startAuthUid: string | null;
}

/** Operator links (bootstrap / recover-admin) are random secrets, only their hash is stored (9.12). */
export const OPERATOR_TOKEN_PREFIX = "op.";
export const parseOperatorToken = (t: string) => {
  const m = /^op\.([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{20,128})$/.exec(t);
  return m ? { id: m[1], secret: m[2] } : null;
};

/** Evidence hash of an operator link, as resolveEvidence computes it (dev TOTP-off retry path, 9.10.1 B). */
export async function operatorEvidenceHash(token: string): Promise<string> {
  const t = parseOperatorToken(token);
  if (!t) denied("link_invalid");
  const rec = (await operatorRecoveryRef(t.id).get()).data();
  if (!rec || rec.linkHash !== sha256Hex(t.secret)) denied("link_invalid");
  return sha256Hex(`operator|${t.id}|${rec.linkHash}`);
}

async function resolveEvidence(ev: EvidenceInput, req: CallableRequest): Promise<ResolvedEvidence> {
  if (ev.kind === "change") {
    const s = await requireStaff(req, { recentAuthSeconds: 300 });
    const u = (await userRef(s.accountId).get()).data() as UserDoc | undefined;
    if (!u) denied("login_not_active");
    return {
      kind: "change",
      accountId: s.accountId,
      evidenceHash: sha256Hex(`change|${s.uid}`),
      ref: { holderRound: u.holderRound },
      epoch: epochOf(u),
      startAuthUid: s.uid,
    };
  }
  if (ev.kind === "registration" && ev.token.startsWith(OPERATOR_TOKEN_PREFIX)) {
    const t = parseOperatorToken(ev.token);
    if (!t) denied("link_invalid");
    const rec = (await operatorRecoveryRef(t.id).get()).data();
    if (!rec || rec.linkHash !== sha256Hex(t.secret)) denied("link_invalid");
    return {
      kind: "operator",
      accountId: String(rec.accountId),
      evidenceHash: sha256Hex(`operator|${t.id}|${rec.linkHash}`),
      ref: { holderRound: Number(rec.holderRound), operatorRecoveryId: t.id },
      epoch: Number(rec.epoch),
      startAuthUid: null,
    };
  }
  if (ev.kind === "registration") {
    const p = verifyToken<{ p: string; exp: number; a: string; q: string; n: number; r: number; e: number }>(ev.token, "register_complete");
    if (!p) denied("link_invalid");
    return {
      kind: "registration",
      accountId: p.a,
      evidenceHash: sha256Hex(`registration|${ev.token}`),
      ref: { requestId: p.q, requestNo: Number(p.n), holderRound: Number(p.r) },
      epoch: Number(p.e),
      startAuthUid: null,
    };
  }
  const p = verifyToken<{ p: string; exp: number; a: string; q: string; k: number; r: number; e: number }>(ev.token, "password_reset");
  if (!p) denied("link_invalid");
  return {
    kind: "reset",
    accountId: p.a,
    evidenceHash: sha256Hex(`reset|${ev.token}`),
    ref: { requestId: p.q, linkNo: Number(p.k), holderRound: Number(p.r) },
    epoch: Number(p.e),
    startAuthUid: null,
  };
}

// ---------- state checks shared by start and switch (9.11 3단계) ----------

interface StateReads {
  u: UserDoc | null;
  request: RegistrationRequestDoc | null;
  email: { exists: boolean; email?: string; status?: string } | null;
  recovery: Record<string, any> | null;
  operator: Record<string, any> | null;
  startLogin: AuthAccount | null;
}

async function readStateTx(tx: Transaction, kind: OpKind, accountId: string, ref: CredentialOpDoc["ref"], startAuthUid: string | null): Promise<StateReads> {
  const u = await getUserTx(tx, accountId);
  const out: StateReads = { u, request: null, email: null, recovery: null, operator: null, startLogin: null };
  if (ref.requestId) out.request = ((await tx.get(requestRef(ref.requestId))).data() as RegistrationRequestDoc | undefined) ?? null;
  if (kind === "reset" && out.request?.delivery) {
    const d = out.request.delivery;
    if (d.kind === "email" && d.emailId) {
      const e = await tx.get(notifyEmailsCol(accountId).doc(d.emailId));
      out.email = { exists: e.exists, email: e.get("email"), status: e.get("status") };
    } else if (d.kind === "recovery") {
      out.recovery = (await tx.get(recoveryRef(d.deliveryId))).data() ?? null;
    }
  }
  if (ref.operatorRecoveryId) out.operator = (await tx.get(operatorRecoveryRef(ref.operatorRecoveryId))).data() ?? null;
  if (startAuthUid) out.startLogin = ((await tx.get(authAccountRef(startAuthUid))).data() as AuthAccount | undefined) ?? null;
  return out;
}

function assertState(kind: OpKind, st: StateReads, ref: CredentialOpDoc["ref"], epoch: number, startAuthUid: string | null): asserts st is StateReads & { u: UserDoc } {
  const u = st.u;
  if (!u) denied("link_invalid");
  const stale = kind === "change" ? "login_changed" : "link_invalid";
  if (epochOf(u) !== epoch) precondition(stale, "더 이상 유효하지 않습니다.");
  if (u.holderRound !== ref.holderRound) precondition(stale);
  const nowMs = Date.now();
  switch (kind) {
    case "registration": {
      const r = st.request;
      if (u.status !== "pending_approval" || u.registrationRequestNo !== ref.requestNo) precondition("link_invalid");
      if (!r || r.kind !== "registration" || r.status !== "approved" || r.requestNo !== ref.requestNo || r.accountId !== u.accountId) {
        precondition("link_invalid");
      }
      return;
    }
    case "operator": {
      const o = st.operator;
      if (u.status !== "pending_approval" || u.operatorRecoveryId !== ref.operatorRecoveryId) precondition("link_invalid");
      if (!o || o.used || (o.expiresAt as Timestamp).toMillis() <= nowMs || o.accountId !== u.accountId) precondition("link_invalid");
      return;
    }
    case "reset": {
      const r = st.request;
      if (u.status !== "active") precondition("link_invalid");
      if (!r || r.kind !== "password_reset" || r.status !== "approved" || r.linkNo !== ref.linkNo || r.accountId !== u.accountId) {
        precondition("link_invalid");
      }
      const d = r.delivery;
      if (!d) precondition("link_invalid");
      if (d.kind === "email") {
        // The address the link went to must still be a verified notify email of this account (9.7 4, 9.8 삭제).
        if (!st.email?.exists || st.email.status !== "verified" || st.email.email !== d.email) precondition("link_invalid");
      } else {
        const rec = st.recovery;
        if (!rec || rec.status !== "verified" || rec.cancelled || rec.accountId !== u.accountId || rec.holderRound !== u.holderRound) {
          precondition("link_invalid");
        }
        if ((rec.expiresAt as Timestamp).toMillis() <= nowMs) precondition("link_invalid");
      }
      return;
    }
    case "change": {
      if (u.status !== "active" || !startAuthUid || u.authUid !== startAuthUid) precondition("login_changed", "로그인 계정이 바뀌었습니다.");
      if (!st.startLogin || st.startLogin.status !== "active") precondition("login_changed");
      return;
    }
  }
}

// ---------- op lifecycle ----------

export const opIdFor = (kind: OpKind, accountId: string, requestId: string) => sha256Hex(`credop|${kind}|${accountId}|${requestId}`).slice(0, 32);
const opSecretFor = (opId: string, evidenceHash: string) => hmacHex("credop-secret", opId, evidenceHash).slice(0, 43);
export const attemptUidFor = (opId: string, k: number) => hmacHex("auth-uid", opId, String(k)).slice(0, 28);

export type FlowResult =
  | { stage: "done"; accountId: string; openAssignments: number; opId: string; opSecret: string }
  | { stage: "enroll_totp"; accountId: string; opId: string; opSecret: string; attemptNo: number; uid: string; loginEmail: string; expiresAt: number };

/** Close earlier attempts when a new one starts: pending -> abandoned, confirmed -> lost (only the newest can win). */
function closeOlderAttempts(attempts: CredentialAttempt[]): CredentialAttempt[] {
  return attempts.map((a) =>
    a.status === "pending" ? { ...a, status: "abandoned" } : a.status === "confirmed" ? { ...a, status: "lost" } : a,
  );
}

function abandonEnrollingDocs(tx: Transaction, op: Pick<CredentialOpDoc, "accountType" | "accountId" | "opId">, attempts: CredentialAttempt[]) {
  if (op.accountType !== "admin") return;
  for (const a of attempts) {
    if (a.status === "winner") continue;
    tx.set(authAccountRef(a.uid), { accountId: op.accountId, accountType: "admin", status: "abandoned", opId: op.opId, attemptNo: a.no }, { merge: true });
  }
}

/**
 * Start (or continue) the op for this evidence + requestId and make a new attempt. Non-admin ops are switched in
 * the same call; admin ops return `enroll_totp` and finish with completeCredentialOp (9.11 2-1).
 */
export async function runCredentialFlow(ev: EvidenceInput, req: CallableRequest, requestId: string, newPassword: string): Promise<FlowResult> {
  if (ev.kind === "change") {
    const finished = await finishedChangeOp(req, requestId);
    if (finished) return finished;
  }
  const r = await resolveEvidence(ev, req);
  requireGoodPassword(newPassword, r.accountId);
  const opId = opIdFor(r.kind, r.accountId, requestId);
  const opSecret = opSecretFor(opId, r.evidenceHash);

  const t1 = await db.runTransaction(async (tx) => {
    const opSnap = await tx.get(opRef(opId));
    const st = await readStateTx(tx, r.kind, r.accountId, r.ref, r.startAuthUid);
    const existing = opSnap.data() as CredentialOpDoc | undefined;
    if (existing && existing.evidenceHash !== r.evidenceHash) denied("op_conflict");
    if (existing?.status === "done") return { done: true as const, accountType: existing.accountType };
    assertState(r.kind, st, r.ref, r.epoch, r.startAuthUid);
    const u = st.u;
    const ctl = u.credentialControl;
    let prev: CredentialOpDoc | null = null;
    if (!existing && ctl?.opId && ctl.opId !== opId) prev = ((await tx.get(opRef(ctl.opId))).data() as CredentialOpDoc | undefined) ?? null;
    if (existing) {
      if (existing.status !== "open" || existing.expiresAt.toMillis() <= Date.now()) precondition("op_expired", "시간이 지났습니다. 처음부터 다시 해 주세요.");
      if (ctl?.opId !== opId || epochOf(u) !== existing.epoch) precondition("op_superseded");
    }
    // ---- writes ----
    if (prev && prev.status === "open") {
      tx.update(opRef(prev.opId), { status: "superseded", attempts: closeOlderAttempts(prev.attempts), needsCleanup: true });
      abandonEnrollingDocs(tx, prev, prev.attempts);
    }
    const base: CredentialOpDoc = existing ?? {
      opId,
      kind: r.kind,
      accountId: u.accountId,
      accountType: u.accountType,
      evidenceHash: r.evidenceHash,
      secretHash: sha256Hex(opSecret),
      epoch: epochOf(u),
      startAuthUid: r.startAuthUid,
      ref: r.ref,
      status: "open",
      attempts: [],
      nextAttemptNo: 1,
      winnerUid: null,
      expiresAt: Timestamp.fromMillis(Date.now() + LIMITS.credentialOpMinutes * 60_000),
      createdAt: Timestamp.now(),
      doneAt: null,
      needsCleanup: true,
    };
    const k = base.nextAttemptNo;
    const uid = attemptUidFor(opId, k);
    const attempts = [...closeOlderAttempts(base.attempts), { no: k, uid, status: "pending" as const, createdAt: Timestamp.now() }];
    abandonEnrollingDocs(tx, base, base.attempts);
    tx.set(opRef(opId), { ...base, attempts, nextAttemptNo: k + 1 });
    tx.set(attemptUidRef(uid), { opId, attemptNo: k, accountId: u.accountId, createdAt: FieldValue.serverTimestamp() });
    if (!existing) tx.update(userRef(u.accountId), { credentialControl: { epoch: epochOf(u), opId } });
    return { done: false as const, k, uid, accountType: u.accountType, expiresAt: base.expiresAt.toMillis() };
  });

  if (t1.done) {
    const u = (await userRef(r.accountId).get()).data() as UserDoc | undefined;
    return { stage: "done", accountId: r.accountId, openAssignments: u?.openAssignments ?? 0, opId, opSecret };
  }
  const isAdmin = t1.accountType === "admin";
  // 9.11 2-1 TOTP enrollment for admins; skipped in a listed dev project with ADMIN_TOTP=off (9.10.1 B).
  const enrollTotp = isAdmin && !adminTotpOff();

  // 9.11 step 2: Auth user for this attempt (never reuse a UID).
  try {
    await authOps.createLoginUser(t1.uid, newPassword, isAdmin);
  } catch (e) {
    await setAttemptStatus(opId, t1.k, "pending", "abandoned");
    fail("unavailable", "auth_create_failed", "로그인 계정을 만들지 못했습니다. 다시 시도해 주세요.", { code: (e as { code?: string }).code ?? null });
  }
  const confirmed = await db.runTransaction(async (tx) => {
    const op = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    const a = op?.attempts.find((x) => x.no === t1.k);
    if (!op || !a || a.status !== "pending" || op.status !== "open") return false;
    tx.update(opRef(opId), { attempts: op.attempts.map((x) => (x.no === t1.k ? { ...x, status: "confirmed", confirmedAt: Timestamp.now() } : x)) });
    if (enrollTotp) {
      tx.set(authAccountRef(t1.uid), {
        accountId: op.accountId,
        accountType: op.accountType,
        scopeCode: null,
        status: "enrolling",
        createdFor: op.kind,
        opId,
        attemptNo: t1.k,
        enrollingUntil: op.expiresAt,
        createdAt: FieldValue.serverTimestamp(),
        retiredAt: null,
      });
    }
    return true;
  });
  if (!confirmed) precondition("op_superseded", "다른 요청이 먼저 처리되었습니다. 다시 시도해 주세요.");

  if (enrollTotp) {
    return {
      stage: "enroll_totp",
      accountId: r.accountId,
      opId,
      opSecret,
      attemptNo: t1.k,
      uid: t1.uid,
      loginEmail: loginEmailFor(t1.uid),
      expiresAt: t1.expiresAt,
    };
  }
  const done = await switchLogin(opId, t1.k, null);
  return { ...done, opId, opSecret };
}

/**
 * 9.11 끊긴 경우 for a password change: after the switch the caller's (old) login is retired, so requireStaff would
 * reject a retry. A retry with the same requestId from that same old uid whose op already finished only REPORTS
 * done (with the op secret it would have received); it grants nothing and changes nothing.
 */
async function finishedChangeOp(req: CallableRequest, requestId: string): Promise<FlowResult | null> {
  let uid: string;
  try {
    uid = checkStaffToken(req.auth).uid;
  } catch {
    return null;
  }
  const login = (await authAccountRef(uid).get()).data() as AuthAccount | undefined;
  if (!login?.accountId || login.status === "active") return null; // active login: the normal path handles it
  const opId = opIdFor("change", login.accountId, requestId);
  const op = (await opRef(opId).get()).data() as CredentialOpDoc | undefined;
  const evidenceHash = sha256Hex(`change|${uid}`);
  if (!op || op.status !== "done" || op.kind !== "change" || op.startAuthUid !== uid || op.evidenceHash !== evidenceHash) return null;
  const u = (await userRef(op.accountId).get()).data() as UserDoc | undefined;
  return { stage: "done", accountId: op.accountId, openAssignments: u?.openAssignments ?? 0, opId, opSecret: opSecretFor(opId, evidenceHash) };
}

async function setAttemptStatus(opId: string, k: number, from: CredentialAttempt["status"], to: CredentialAttempt["status"]) {
  await db.runTransaction(async (tx) => {
    const op = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    if (!op) return;
    if (!op.attempts.some((a) => a.no === k && a.status === from)) return;
    tx.update(opRef(opId), { attempts: op.attempts.map((a) => (a.no === k && a.status === from ? { ...a, status: to } : a)) });
  });
}

/**
 * Admin path of completeCredentialOp: the caller is signed in AS the attempt's new uid with password + TOTP (9.11 2-1 4/5).
 */
export async function completeAdminOp(req: CallableRequest, opId: string, attemptNo: number) {
  const { uid } = checkStaffToken(req.auth, { requireTotp: true });
  if (!(await authOps.hasTotp(uid))) denied("totp_not_enrolled");
  const done = await switchLogin(opId, attemptNo, uid);
  return done;
}

/** 9.11 step 3: the one transaction that links the new login. `callerUid` is set for admin (TOTP) completion. */
export async function switchLogin(opId: string, k: number, callerUid: string | null): Promise<{ stage: "done"; accountId: string; openAssignments: number }> {
  const res = await db.runTransaction(async (tx) => {
    const op = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    if (!op) notFound("op_not_found");
    const st = await readStateTx(tx, op.kind, op.accountId, op.ref, op.startAuthUid);
    const attempt = op.attempts.find((a) => a.no === k);
    let enrolling: AuthAccount | null = null;
    if (op.accountType === "admin" && attempt) enrolling = ((await tx.get(authAccountRef(attempt.uid))).data() as AuthAccount | undefined) ?? null;
    const extra = op.kind === "registration" || op.kind === "operator" ? await readActivationTx(tx, op, st.u, st.request) : null;
    const counters = await readRoleCounters(tx);

    // ---- checks (all again, 9.11 3) ----
    if (op.status === "done" && op.winnerUid === attempt?.uid) return { already: true as const, op };
    if (op.status !== "open" || op.winnerUid) precondition("op_closed", "이미 끝났거나 취소된 작업입니다.");
    if (op.expiresAt.toMillis() <= Date.now()) precondition("op_expired", "시간이 지났습니다. 처음부터 다시 해 주세요.");
    if (!attempt || attempt.status !== "confirmed") precondition("attempt_not_confirmed");
    assertState(op.kind, st, op.ref, op.epoch, op.startAuthUid);
    const u = st.u;
    if (u.credentialControl?.opId !== opId || epochOf(u) !== op.epoch) precondition("op_superseded");
    const totpOff = adminTotpOff();
    if (op.accountType === "admin" && !totpOff) {
      if (!callerUid || callerUid !== attempt.uid) denied("totp_login_required");
      if (!enrolling || enrolling.status !== "enrolling" || enrolling.opId !== opId || enrolling.attemptNo !== k) denied("totp_login_required");
      if ((enrolling.enrollingUntil?.toMillis() ?? 0) <= Date.now()) precondition("op_expired");
    } else if (callerUid) {
      denied("wrong_account_type");
    }

    // ---- writes ----
    const newUid = attempt.uid;
    const oldUid = u.authUid ?? null;
    const activating = op.kind === "registration" || op.kind === "operator";
    tx.update(userRef(u.accountId), {
      authUid: newUid,
      credentialControl: { epoch: op.epoch, opId: null },
      ...(activating
        ? { status: "active", initialLoginUntil: null, initialLoginFailures: 0, resettingFor: null, operatorRecoveryId: null }
        : {}),
    });
    tx.set(authAccountRef(newUid), {
      accountId: u.accountId,
      accountType: u.accountType,
      scopeCode: u.scopeCode,
      status: "active",
      createdFor: op.kind,
      opId,
      attemptNo: k,
      enrollingUntil: null,
      createdAt: FieldValue.serverTimestamp(),
      retiredAt: null,
      // Dev rules read this (9.10.1 B); production rules and servers never trust it.
      ...(u.accountType === "admin" && totpOff ? { mfa: "off" as const } : {}),
    });
    if (oldUid && oldUid !== newUid) {
      tx.set(authAccountRef(oldUid), { status: "retired", retiredAt: FieldValue.serverTimestamp(), needsAuthDisable: true }, { merge: true });
    }
    const attempts = op.attempts.map((a) =>
      a.no === k ? { ...a, status: "winner" as const } : a.status === "pending" || a.status === "confirmed" ? { ...a, status: "lost" as const } : a,
    );
    abandonEnrollingDocs(tx, op, attempts);
    tx.update(opRef(opId), { status: "done", winnerUid: newUid, attempts, doneAt: FieldValue.serverTimestamp() });

    // consume the one-time link
    if (op.ref.requestId) tx.update(requestRef(op.ref.requestId), { status: "completed", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    if (op.kind === "reset" && st.request?.delivery?.kind === "recovery") {
      tx.update(recoveryRef(st.request.delivery.deliveryId), { status: "used", usedAt: FieldValue.serverTimestamp() });
    }
    if (op.ref.operatorRecoveryId) tx.update(operatorRecoveryRef(op.ref.operatorRecoveryId), { used: true, usedAt: FieldValue.serverTimestamp() });

    if (activating) commitActivation(tx, op, u, st.request, extra!, counters);
    writeAudit(tx, {
      action: `credential.${op.kind}`,
      actor: { accountId: u.accountId, authUid: newUid },
      target: `users/${u.accountId}`,
      details: { opId, attemptNo: k, previousAuthUid: oldUid, holderRound: u.holderRound },
    });
    return { already: false as const, op, oldUid, openAssignments: u.openAssignments ?? 0, accountId: u.accountId };
  });
  if (res.already) {
    const u = (await userRef(res.op.accountId).get()).data() as UserDoc | undefined;
    return { stage: "done", accountId: res.op.accountId, openAssignments: u?.openAssignments ?? 0 };
  }
  // 9.11 step 4: cleanup, retried later by cleanupAuthAccounts on failure.
  await disableRetiredLogin(res.oldUid);
  if (res.op.kind === "registration") {
    try {
      await reexpandNoRecipientEvents(res.accountId);
    } catch {
      /* mail module retries on its own schedule */
    }
  }
  return { stage: "done", accountId: res.accountId, openAssignments: res.openAssignments };
}

// ---------- activation extras (registration complete / operator recovery) ----------

interface ActivationReads {
  existingEmails: string[];
  dept: { code: string; name: string; redirect: LeaderRedirect | null; redirectVersion: number } | null;
  targetDeptName: string | null;
  targetLeader: UserDoc | null;
  chair: UserDoc | null;
}

async function readActivationTx(tx: Transaction, op: CredentialOpDoc, u: UserDoc | null, request: RegistrationRequestDoc | null): Promise<ActivationReads> {
  const out: ActivationReads = { existingEmails: [], dept: null, targetDeptName: null, targetLeader: null, chair: null };
  if (!u) return out;
  if (request?.applicant?.emails?.length) {
    const es = await tx.get(notifyEmailsCol(u.accountId));
    out.existingEmails = es.docs.map((d) => String(d.get("email")));
  }
  if (u.accountType === "dept" && u.scopeCode) {
    const d = await tx.get(db.doc(`departments/${u.scopeCode}`));
    if (d.exists) {
      out.dept = { code: u.scopeCode, name: String(d.get("name") ?? u.label), redirect: (d.get("redirect") as LeaderRedirect | null) ?? null, redirectVersion: Number(d.get("redirectVersion") ?? 0) };
      const red = out.dept.redirect;
      if (red?.toDeptCode) out.targetDeptName = ((await tx.get(db.doc(`departments/${red.toDeptCode}`))).get("name") as string) ?? red.toDeptCode;
      if (red?.toId) out.targetLeader = await getUserTx(tx, red.toId);
    }
    const cc = committeeOfScope(u.scopeCode);
    const chairId = cc ? ((await tx.get(db.doc(`committees/${cc}`))).get("chairId") as string | null) : null;
    if (chairId) out.chair = await getUserTx(tx, chairId);
  }
  void op;
  return out;
}

function commitActivation(
  tx: Transaction,
  op: CredentialOpDoc,
  u: UserDoc,
  request: RegistrationRequestDoc | null,
  x: ActivationReads,
  counters: Awaited<ReturnType<typeof readRoleCounters>>,
) {
  const at = FieldValue.serverTimestamp();
  // Holder round record (2.3): who applied, who approved, when activated.
  tx.set(
    holderRef(u.accountId, u.holderRound),
    {
      round: u.holderRound,
      holderName: u.holderName ?? request?.applicant?.name ?? null,
      holderPhone: u.holderPhone ?? request?.applicant?.phone ?? null,
      ...(request && request.source === "initial"
        ? { appliedAt: request.createdAt, approvedBy: request.decision?.by ?? null, approvedAt: request.decision?.at ?? null, method: request.decision?.method ?? null }
        : {}),
      ...(op.kind === "operator" ? { operatorRecoveryId: op.ref.operatorRecoveryId ?? null } : {}),
      activatedAt: at,
      endedAt: null,
    },
    { merge: true },
  );
  // Applicant's verified emails become the account's notify emails (9.5 1).
  // The login mail proven by the initial challenge is marked "login mail" (2.2 Q43) while it is still the login id.
  if (request?.source === "initial") {
    const loginEmail = request.applicant?.loginEmail && request.applicant.loginEmail === u.loginId ? request.applicant.loginEmail : null;
    for (const email of request.applicant?.emails ?? []) {
      if (x.existingEmails.includes(email)) continue;
      tx.create(notifyEmailsCol(u.accountId).doc(), {
        email,
        status: "verified",
        verifyCodeHash: null,
        verifyExpiresAt: null,
        verifyAttempts: 0,
        addedAt: at,
        verifiedAt: at,
        ...(email === loginEmail ? { loginMail: true } : {}),
      });
    }
  }
  // Counters move only when the account becomes active here (revoke took it out when it left `active`).
  if (u.accountType === "finance" && u.status !== "active") {
    tx.set(financeRef(), { activeAccounts: counters.finance.activeAccounts + 1 }, { merge: true });
  }
  if (u.accountType === "admin" && !counters.admins.includes(u.accountId)) {
    tx.set(adminsRef(), { active: [...counters.admins, u.accountId] }, { merge: true });
  }
  // 6.3 / Q16: a dept leader finishing registration clears the redirect on its department.
  if (x.dept?.redirect) {
    // Close the redirect period in the history before the version bump (workflow module, 6.3 이력).
    closeRedirectHistory(tx, x.dept as unknown as Department, { kind: "auto_cleared", by: "system" });
    tx.update(db.doc(`departments/${x.dept.code}`), {
      redirect: null,
      redirectVersion: x.dept.redirectVersion + 1,
      updatedAt: at,
      updatedBy: "system",
    });
    const to: MailRecipient[] = x.targetLeader ? [accountRecipient(x.targetLeader)] : [];
    const cc: MailRecipient[] = x.chair && x.chair.status === "active" ? [accountRecipient(x.chair)] : [];
    if (to.length || cc.length) {
      enqueueMail(tx, {
        type: "redirect_changed",
        to: to.length ? to : cc,
        cc: to.length ? cc : [],
        data: { departmentName: x.dept.name, targetDepartmentName: x.targetDeptName, action: "auto_cleared" },
      });
    }
    writeAudit(tx, {
      action: "redirect.auto_clear",
      actor: "system",
      target: `departments/${x.dept.code}`,
      details: { toId: x.dept.redirect.toId ?? null, redirectVersion: x.dept.redirectVersion + 1 },
    });
  }
  const cc = u.accountType === "dept" && x.chair && x.chair.status === "active" ? [accountRecipient(x.chair)] : [];
  enqueueMail(tx, {
    type: "registration_completed",
    to: [ADMINS_RECIPIENT, ...cc],
    data: { accountId: u.accountId, label: u.label, holderName: u.holderName },
  });
}

// ---------- result lookup ----------

export async function credentialOpResult(opId: string, opSecret: string) {
  const op = (await opRef(opId).get()).data() as CredentialOpDoc | undefined;
  if (!op || op.secretHash !== sha256Hex(opSecret)) notFound("op_not_found");
  const expired = op.status === "open" && op.expiresAt.toMillis() <= Date.now();
  return { status: expired ? "expired" : op.status, done: op.status === "done" };
}

export function requireRequestId(id: string) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) invalid("invalid_request_id");
  return id;
}
