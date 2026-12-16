// 9.14.8 비밀번호를 잊었을 때: 개인 이메일 인증으로 직접 재설정 (Q64), bound as in 9.14.10 G.
//
//   requestSelfPasswordReset(address)        anonymous session. Same answer whatever the outcome: { requestId, minutes },
//                                            >= 300 ms. A 6-digit code goes ONLY to the account's valid login alias.
//   verifySelfPasswordReset(requestId, code) same anonymous session. Re-checks the binding; returns a 15-minute proof
//                                            (signed token, purpose "self_reset").
//   completeSelfPasswordReset(proof, pw)     9.11 credential op: new login, old logins end at once, origin "reset_link",
//                                            no mustChange. Proof consumption and the op link are one transaction; the
//                                            final link transaction checks everything again. Same proof again after
//                                            the switch reports done (9.11 작업 ID 규칙).
//
// Binding (9.14.10 G): account, current authUid, holderRound, credential epoch, alias reservationId, anonymous uid.
// A new request voids the previous code and its unused proof (selfResetAccounts/{accountId}.currentRequestId).
// Not eligible (same answer): unknown address, no valid alias, account not active, alias changed by the holder less
// than 72 hours ago (loginAlias.changedAt), production admin accounts (allowed in a dev project with ADMIN_TOTP=off).
//
// Collections (functions only; rules deny by default):
//   selfResets/{requestId}           { accountId, authUid, holderRound, epoch, reservationId, aliasKeyHash, anonUid,
//                                      codeHash, attempts, expiresAt, status, proofNo, proofExpiresAt, opId, ... }
//   selfResetAccounts/{accountId}    { currentRequestId }
import { applyRetireDevices, readRetireDevicesTx } from "./remember";
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { LIMITS } from "../shared/constants";
import type { AuthAccount } from "../shared/types";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, fail, invalid, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { clientIp, requireAnonymous } from "../lib/session";
import { hmacHex, randomDigits, randomId, sha256Hex, signToken, verifyToken, type TokenPayload } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { adminTotpOff } from "../lib/env";
import { isCurrentDefaultPassword } from "../lib/defaultPassword";
import { attemptUidRef, authAccountRef, epochOf, getUserTx, opRef, requireGoodPassword, userRef, type CredentialAttempt, type CredentialOpDoc, type UserDoc } from "./model";
import { lookupAddress, loginIdDocRef } from "./addressReservations";
import { reservationHeldBy, reservationState, type LoginIdReservation } from "./loginIds";
import { attemptUidFor } from "./credentialOps";
import { authOps } from "./authOps";
import { disableRetiredLogin } from "./revoke";

export const SELF_RESET_MIN_MS = 300;
export const SELF_RESET_CODE_MINUTES = 15;
export const SELF_RESET_PROOF_MINUTES = 15;
/** 9.14.8 4): no self reset for 72 hours after the holder changed the login alias. */
export const RECENT_ALIAS_HOURS = 72;
/** Op kind stored on credentialOps docs of this flow (not handled by the generic switch; see completeCredentialOp). */
export const SELF_RESET_OP_KIND = "self_reset" as const;

const resetRef = (id: string) => db.doc(`selfResets/${id}`);
const accountPtrRef = (accountId: string) => db.doc(`selfResetAccounts/${accountId}`);
const codeHashOf = (requestId: string, code: string) => hmacHex("self-reset-code", requestId, code);
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function withMinTime<T>(minMs: number, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await fn();
  } finally {
    const left = minMs - (Date.now() - started);
    if (left > 0) await sleep(left);
  }
}

/** IP band for the audit log (IPv4 /24, IPv6 /48); never the full address. */
export function ipBand(ip: string): string {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.split(".").slice(0, 3).join(".") + ".0/24";
  if (ip.includes(":")) return ip.split(":").slice(0, 3).join(":") + "::/48";
  return "unknown";
}

/** True while the holder's last alias change is less than 72 hours old (server time). */
export function aliasRecentlyChanged(u: Pick<UserDoc, "loginAlias">, nowMs = Date.now()): boolean {
  const at = u.loginAlias?.changedAt?.toMillis?.();
  return typeof at === "number" && nowMs < at + RECENT_ALIAS_HOURS * 3600_000;
}

/** Production admin accounts never use self reset (9.14.8 4); dev with ADMIN_TOTP=off allows it. */
const adminBlocked = (u: Pick<UserDoc, "accountType">) => u.accountType === "admin" && !adminTotpOff();

/**
 * Why `u` cannot use self reset now, or null. `slot` = loginIds doc of u.loginAlias.keyHash (read by the caller).
 */
export function selfResetProblem(u: UserDoc | null, slot: LoginIdReservation | null, nowMs = Date.now()): string | null {
  if (!u) return "no_account";
  if (u.status !== "active" || !u.authUid) return "not_active";
  if (adminBlocked(u)) return "admin";
  const a = u.loginAlias;
  if (!a) return "no_alias";
  if (a.holderRound !== u.holderRound || !reservationHeldBy(slot, u, a.email, a.keyHash) || reservationState(slot!) !== "active") return "no_alias";
  if (a.email === u.loginId) return "no_alias";
  if (aliasRecentlyChanged(u, nowMs)) return "recent_alias";
  return null;
}

async function readSlotTx(tx: Transaction, u: UserDoc | null): Promise<LoginIdReservation | null> {
  if (!u?.loginAlias) return null;
  return ((await tx.get(loginIdDocRef(u.loginAlias.keyHash))).data() as LoginIdReservation | undefined) ?? null;
}

interface ResetDoc {
  accountId: string;
  authUid: string;
  holderRound: number;
  epoch: number;
  reservationId: string;
  aliasKeyHash: string;
  anonUid: string;
  codeHash: string | null;
  attempts: number;
  expiresAt: Timestamp;
  status: "sent" | "verified" | "used" | "done" | "void";
  proofNo: number;
  proofExpiresAt: Timestamp | null;
  opId: string | null;
}

/** The request's binding still matches the account now (9.14.10 G). */
function bindingProblem(d: ResetDoc, u: UserDoc | null, slot: LoginIdReservation | null, nowMs = Date.now()): string | null {
  const p = selfResetProblem(u, slot, nowMs);
  if (p) return p;
  if (u!.accountId !== d.accountId || u!.authUid !== d.authUid || u!.holderRound !== d.holderRound || epochOf(u!) !== d.epoch) return "binding_changed";
  if (u!.loginAlias!.reservationId !== d.reservationId || u!.loginAlias!.keyHash !== d.aliasKeyHash) return "binding_changed";
  return null;
}

/** Counts one hit; false (no throw) when over a limit so the caller can answer the same way. */
async function underLimits(limits: Parameters<typeof hitLimits>[0]): Promise<boolean> {
  try {
    await hitLimits(limits);
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === "resource-exhausted") return false;
    throw e;
  }
}

// ---------- 1) request ----------

export const requestSelfPasswordResetDef = defineCallable({ schema: z.object({ address: z.string().max(300) }) }, async (data, req) => {
  const anon = requireAnonymous(req);
  const requestId = randomId(18);
  await withMinTime(SELF_RESET_MIN_MS, async () => {
    try {
      await sendCode(data.address, requestId, anon.uid, req);
    } catch (e) {
      // Same answer whatever happened (9.14.8 같은 응답). Log only a code, never the address.
      console.error("requestSelfPasswordReset", (e as { code?: string; message?: string }).code ?? "error");
    }
  });
  return { requestId, minutes: SELF_RESET_CODE_MINUTES };
});

async function sendCode(address: string, requestId: string, anonUid: string, req: CallableRequest) {
  const ip = clientIp(req);
  if (!(await underLimits([
    { key: `selfReset:ip:${ip}`, max: 10, windowSeconds: 3600 },
    { key: `selfReset:all`, max: 500, windowSeconds: 86400 },
  ]))) return;
  const l = await lookupAddress(address);
  const o = l?.owner;
  // A pending alias (registration in progress) never names an account here.
  if (!o || (o.kind === "alias" && o.state !== "active")) return;
  const accountId = o.accountId;
  if (!(await underLimits([
    { key: `selfReset:acct:${accountId}:h`, max: 3, windowSeconds: 3600 },
    { key: `selfReset:acct:${accountId}:d`, max: 5, windowSeconds: 86400 },
  ]))) return;
  const code = randomDigits(6);
  await db.runTransaction(async (tx) => {
    const u = await getUserTx(tx, accountId);
    const slot = await readSlotTx(tx, u);
    const ptr = await tx.get(accountPtrRef(accountId));
    const prevId = ptr.get("currentRequestId") as string | undefined;
    const prev = prevId ? await tx.get(resetRef(prevId)) : null;
    if (selfResetProblem(u, slot)) return;
    const a = u!.loginAlias!;
    // ---- writes ----
    if (prev?.exists && (prev.get("status") === "sent" || prev.get("status") === "verified")) {
      tx.update(prev.ref, { status: "void", codeHash: null, voidedAt: FieldValue.serverTimestamp() });
    }
    tx.create(resetRef(requestId), {
      accountId,
      authUid: u!.authUid!,
      holderRound: u!.holderRound,
      epoch: epochOf(u!),
      reservationId: a.reservationId,
      aliasKeyHash: a.keyHash,
      anonUid,
      codeHash: codeHashOf(requestId, code),
      attempts: 0,
      expiresAt: Timestamp.fromMillis(Date.now() + SELF_RESET_CODE_MINUTES * 60_000),
      status: "sent",
      proofNo: 0,
      proofExpiresAt: null,
      opId: null,
      createdAt: FieldValue.serverTimestamp(),
    } satisfies ResetDoc & { createdAt: unknown });
    tx.set(accountPtrRef(accountId), { currentRequestId: requestId, updatedAt: FieldValue.serverTimestamp() });
    enqueueMail(tx, {
      type: "self_reset_code",
      to: [{ kind: "address", email: a.email }],
      data: { code, minutes: SELF_RESET_CODE_MINUTES, accountId, requestId },
    });
    writeAudit(tx, { action: "password_reset.self_request", actor: "claimant", target: `users/${accountId}`, details: { requestId, holderRound: u!.holderRound, ipBand: ipBand(clientIp(req)) } });
  });
}

// ---------- 2) verify -> proof ----------

interface ProofPayload extends TokenPayload {
  a: string;
  q: string;
  n: number;
  u: string;
  r: number;
  e: number;
  s: string;
  x: string;
}

export const verifySelfPasswordResetDef = defineCallable(
  { schema: z.object({ requestId: z.string().max(64), code: z.string().max(12) }) },
  async (data, req) => {
    const anon = requireAnonymous(req);
    await hitLimits([{ key: `selfResetVerify:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 }]);
    const requestId = data.requestId.trim();
    if (!REQUEST_ID_RE.test(requestId)) invalid("code_invalid", "확인 코드가 맞지 않습니다.");
    const out = await db.runTransaction(async (tx) => {
      const snap = await tx.get(resetRef(requestId));
      const d = snap.data() as ResetDoc | undefined;
      if (!d || d.anonUid !== anon.uid) return { r: "code_invalid" as const };
      const u = await getUserTx(tx, d.accountId);
      const slot = await readSlotTx(tx, u);
      const ptr = await tx.get(accountPtrRef(d.accountId));
      if (d.status !== "sent" || !d.codeHash || ptr.get("currentRequestId") !== requestId) return { r: "code_expired" as const };
      if ((d.attempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return { r: "code_locked" as const };
      if (d.expiresAt.toMillis() <= Date.now()) return { r: "code_expired" as const };
      if (codeHashOf(requestId, data.code.trim()) !== d.codeHash) {
        tx.update(snap.ref, { attempts: FieldValue.increment(1) });
        return { r: "code_invalid" as const };
      }
      if (bindingProblem(d, u, slot)) {
        tx.update(snap.ref, { status: "void", codeHash: null, voidedAt: FieldValue.serverTimestamp() });
        return { r: "reset_unavailable" as const };
      }
      const proofNo = (d.proofNo ?? 0) + 1;
      const expMs = Date.now() + SELF_RESET_PROOF_MINUTES * 60_000;
      tx.update(snap.ref, { status: "verified", codeHash: null, proofNo, proofExpiresAt: Timestamp.fromMillis(expMs), verifiedAt: FieldValue.serverTimestamp() });
      const payload: Omit<ProofPayload, "p" | "exp" | "kid"> = { a: d.accountId, q: requestId, n: proofNo, u: d.authUid, r: d.holderRound, e: d.epoch, s: d.reservationId, x: anon.uid };
      return { r: "ok" as const, proof: signToken({ p: "self_reset", exp: Math.floor(expMs / 1000), ...payload }), expiresAt: expMs };
    });
    if (out.r === "reset_unavailable") precondition("reset_unavailable", "지금은 이 방법으로 비밀번호를 바꿀 수 없습니다. 관리자에게 비밀번호 변경을 요청하세요.");
    if (out.r !== "ok") invalid(out.r, "확인 코드가 맞지 않습니다.");
    return { proof: out.proof, expiresAt: out.expiresAt };
  },
);

// ---------- 3) complete (9.11 credential op) ----------

const opIdForProof = (p: ProofPayload) => sha256Hex(`credop|${SELF_RESET_OP_KIND}|${p.a}|${p.q}|${p.n}`).slice(0, 32);
const evidenceHashOf = (p: ProofPayload) => sha256Hex(`${SELF_RESET_OP_KIND}|${p.q}|${p.n}|${p.x}`);

function readProof(token: string, anonUid: string): ProofPayload {
  const p = verifyToken<ProofPayload>(token, "self_reset");
  if (!p || p.x !== anonUid || !REQUEST_ID_RE.test(String(p.q))) denied("link_invalid", "시간이 지났거나 쓸 수 없는 확인입니다. 처음부터 다시 해 주세요.");
  return p;
}

/** Proof still matches the request doc and the account (all of 9.14.10 G). `usedBy`: the op already linked to it. */
function proofProblem(p: ProofPayload, d: ResetDoc | undefined, u: UserDoc | null, slot: LoginIdReservation | null, usedBy: string | null): string | null {
  if (!d || d.accountId !== p.a || d.anonUid !== p.x || d.proofNo !== p.n) return "link_invalid";
  if (d.authUid !== p.u || d.holderRound !== p.r || d.epoch !== p.e || d.reservationId !== p.s) return "link_invalid";
  if (usedBy) {
    if (d.status !== "used" || d.opId !== usedBy) return "link_invalid";
  } else if (d.status !== "verified" || (d.proofExpiresAt?.toMillis() ?? 0) <= Date.now()) {
    return "link_invalid";
  }
  return bindingProblem(d, u, slot) ? "link_invalid" : null;
}

const closeOlder = (attempts: CredentialAttempt[]): CredentialAttempt[] =>
  attempts.map((a) => (a.status === "pending" ? { ...a, status: "abandoned" } : a.status === "confirmed" ? { ...a, status: "lost" } : a));

export const completeSelfPasswordResetDef = defineCallable(
  { schema: z.object({ proof: z.string().min(10).max(4096), newPassword: z.string().min(1).max(200) }) },
  async (data, req) => {
    const anon = requireAnonymous(req);
    await hitLimits([{ key: `credLink:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 }]);
    const p = readProof(data.proof, anon.uid);
    requireGoodPassword(data.newPassword, p.a);
    if (await isCurrentDefaultPassword(data.newPassword)) invalid("password_is_default", "기본 비밀번호는 쓸 수 없습니다.");
    const opId = opIdForProof(p);
    const evidenceHash = evidenceHashOf(p);
    const secretHash = sha256Hex(hmacHex("credop-secret", opId, evidenceHash));

    // T1: consume the proof and link it to the op (one transaction), new attempt.
    const t1 = await db.runTransaction(async (tx) => {
      const opSnap = await tx.get(opRef(opId));
      const reqSnap = await tx.get(resetRef(p.q));
      const u = await getUserTx(tx, p.a);
      const slot = await readSlotTx(tx, u);
      const existing = opSnap.data() as CredentialOpDoc | undefined;
      if (existing && existing.evidenceHash !== evidenceHash) denied("op_conflict");
      if (existing?.status === "done") return { done: true as const };
      const d = reqSnap.data() as ResetDoc | undefined;
      const problem = proofProblem(p, d, u, slot, existing ? opId : null);
      if (problem) precondition(problem, "시간이 지났거나 쓸 수 없는 확인입니다. 처음부터 다시 해 주세요.");
      const ctl = u!.credentialControl;
      let prev: CredentialOpDoc | null = null;
      if (!existing && ctl?.opId && ctl.opId !== opId) prev = ((await tx.get(opRef(ctl.opId))).data() as CredentialOpDoc | undefined) ?? null;
      if (existing) {
        if (existing.status !== "open" || existing.expiresAt.toMillis() <= Date.now()) precondition("op_expired", "시간이 지났습니다. 처음부터 다시 해 주세요.");
        if (ctl?.opId !== opId || epochOf(u!) !== existing.epoch) precondition("op_superseded");
      }
      // ---- writes ----
      if (prev && prev.status === "open") tx.update(opRef(prev.opId), { status: "superseded", attempts: closeOlder(prev.attempts), needsCleanup: true });
      const base: CredentialOpDoc = existing ?? {
        opId,
        kind: SELF_RESET_OP_KIND,
        accountId: u!.accountId,
        accountType: u!.accountType,
        evidenceHash,
        secretHash,
        epoch: epochOf(u!),
        startAuthUid: u!.authUid ?? null,
        ref: { holderRound: u!.holderRound },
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
      tx.set(opRef(opId), { ...base, attempts: [...closeOlder(base.attempts), { no: k, uid, status: "pending" as const, createdAt: Timestamp.now() }], nextAttemptNo: k + 1 });
      tx.set(attemptUidRef(uid), { opId, attemptNo: k, accountId: u!.accountId, createdAt: FieldValue.serverTimestamp() });
      if (!existing) {
        tx.update(userRef(u!.accountId), { credentialControl: { epoch: epochOf(u!), opId } });
        tx.update(reqSnap.ref, { status: "used", opId, usedAt: FieldValue.serverTimestamp() });
      }
      return { done: false as const, k, uid, isAdmin: u!.accountType === "admin" };
    });
    if (t1.done) return { stage: "done" as const };

    try {
      await authOps.createLoginUser(t1.uid, data.newPassword, t1.isAdmin);
    } catch (e) {
      await setAttempt(opId, t1.k, "pending", "abandoned");
      fail("unavailable", "auth_create_failed", "로그인 계정을 만들지 못했습니다. 다시 시도해 주세요.", { code: (e as { code?: string }).code ?? null });
    }
    const confirmed = await setAttempt(opId, t1.k, "pending", "confirmed");
    if (!confirmed) precondition("op_superseded", "다른 요청이 먼저 처리되었습니다. 처음부터 다시 해 주세요.");

    const oldUid = await switchSelfReset(p, opId, t1.k, req);
    await disableRetiredLogin(oldUid);
    return { stage: "done" as const };
  },
);

async function setAttempt(opId: string, k: number, from: CredentialAttempt["status"], to: CredentialAttempt["status"]): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const op = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    if (!op || (to === "confirmed" && op.status !== "open")) return false;
    if (!op.attempts.some((a) => a.no === k && a.status === from)) return false;
    tx.update(opRef(opId), { attempts: op.attempts.map((a) => (a.no === k && a.status === from ? { ...a, status: to, ...(to === "confirmed" ? { confirmedAt: Timestamp.now() } : {}) } : a)) });
    return true;
  });
}

/** 9.11 3단계 for self reset: link the new login after checking the proof binding and the op again. */
async function switchSelfReset(p: ProofPayload, opId: string, k: number, req: CallableRequest): Promise<string | null> {
  return db.runTransaction(async (tx) => {
    const op = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    const reqSnap = await tx.get(resetRef(p.q));
    const u = await getUserTx(tx, p.a);
    const slot = await readSlotTx(tx, u);
    const oldLogin = u?.authUid ? (((await tx.get(authAccountRef(u.authUid))).data() as AuthAccount | undefined) ?? null) : null;
    // 9.10.2 E: devices of the login this switch retires (read before any write).
    const retireDevices = await readRetireDevicesTx(tx, u?.authUid ?? null);
    if (!op) precondition("op_closed");
    const attempt = op.attempts.find((a) => a.no === k);
    if (op.status !== "open" || op.winnerUid) precondition("op_closed", "이미 끝났거나 취소된 작업입니다.");
    if (op.expiresAt.toMillis() <= Date.now()) precondition("op_expired", "시간이 지났습니다. 처음부터 다시 해 주세요.");
    if (!attempt || attempt.status !== "confirmed") precondition("attempt_not_confirmed");
    const problem = proofProblem(p, reqSnap.data() as ResetDoc | undefined, u, slot, opId);
    if (problem) precondition(problem, "시간이 지났거나 쓸 수 없는 확인입니다. 처음부터 다시 해 주세요.");
    if (u!.credentialControl?.opId !== opId || epochOf(u!) !== op.epoch || u!.authUid !== op.startAuthUid) precondition("op_superseded");
    if (!oldLogin || oldLogin.status !== "active") precondition("op_superseded");
    const acc = u!;
    // ---- writes ----
    const newUid = attempt.uid;
    const oldUid = acc.authUid ?? null;
    tx.update(userRef(acc.accountId), { authUid: newUid, credentialControl: { epoch: op.epoch, opId: null } });
    tx.set(authAccountRef(newUid), {
      accountId: acc.accountId,
      accountType: acc.accountType,
      scopeCode: acc.scopeCode,
      status: "active",
      createdFor: SELF_RESET_OP_KIND,
      opId,
      attemptNo: k,
      enrollingUntil: null,
      createdAt: FieldValue.serverTimestamp(),
      retiredAt: null,
      origin: "reset_link",
      mustChange: false,
      mustChangeUntil: null,
      transferCodeHash: null,
      ...(acc.accountType === "admin" && adminTotpOff() ? { mfa: "off" as const } : {}),
    });
    if (oldUid && oldUid !== newUid) {
      tx.set(authAccountRef(oldUid), { status: "retired", retiredAt: FieldValue.serverTimestamp(), needsAuthDisable: true }, { merge: true });
      applyRetireDevices(tx, retireDevices, "password_changed", acc.accountId);
    }
    const attempts = op.attempts.map((a) =>
      a.no === k ? { ...a, status: "winner" as const } : a.status === "pending" || a.status === "confirmed" ? { ...a, status: "lost" as const } : a,
    );
    tx.update(opRef(opId), { status: "done", winnerUid: newUid, attempts, doneAt: FieldValue.serverTimestamp() });
    tx.update(reqSnap.ref, { status: "done", doneAt: FieldValue.serverTimestamp() });
    const to = [
      ...(acc.loginId ? [{ kind: "address" as const, email: acc.loginId }] : []),
      ...(acc.loginAlias && acc.loginAlias.email !== acc.loginId ? [{ kind: "address" as const, email: acc.loginAlias.email }] : []),
    ];
    if (to.length) enqueueMail(tx, { type: "self_reset_done", to, data: { accountId: acc.accountId, label: acc.label } });
    writeAudit(tx, {
      action: "credential.self_reset",
      actor: { accountId: acc.accountId, authUid: newUid },
      target: `users/${acc.accountId}`,
      details: { method: "self_email", opId, attemptNo: k, previousAuthUid: oldUid, holderRound: acc.holderRound, ipBand: ipBand(clientIp(req)) },
    });
    return oldUid;
  });
}
