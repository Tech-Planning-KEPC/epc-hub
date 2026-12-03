// 9.7 비밀번호를 잊었을 때: request -> approver checks the holder -> one-time link (1h) to ONE verified notify email,
// or (admin, no verified email) a recovery address that must first be proven with a 6-digit code.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { LIMITS } from "../shared/constants";
import { PATHS } from "../shared/urls";
import type { OneTimeLinkSpec } from "../shared/mailTypes";
import type { StaffSession } from "../lib/session";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, invalid, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { actorOf, clientIp, recheckStaffInTx, requireStaff } from "../lib/session";
import { hmacHex, randomDigits } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { isValidReason } from "../shared/claimRules";
import {
  epochOf,
  getUserTx,
  normalizeEmail,
  notifyEmailsCol,
  recoveryRef,
  requestRef,
  requireAccountId,
  type RegistrationRequestDoc,
  type UserDoc,
} from "./model";
import { assertCanDecideTx, resolveApproverTx } from "./approvers";
import { normalizeLoginId, resolveLoginId } from "./loginIds";
import { loginAccountOf, lookupAddress } from "./addressReservations";
import { aliasRecentlyChanged } from "./selfReset";
import { REAUTH_SECONDS } from "./registration";

export const RESET_LINK_HOURS = 1;
export const RECOVERY_MINUTES = 60;

export function resetLinkSpec(r: Pick<RegistrationRequestDoc, "accountId">, requestId: string, linkNo: number, u: UserDoc): OneTimeLinkSpec {
  return {
    purpose: "password_reset",
    path: PATHS.passwordComplete,
    ttlDays: RESET_LINK_HOURS / 24,
    payload: { a: r.accountId, q: requestId, k: linkNo, r: u.holderRound, e: epochOf(u) },
  };
}

// ---------- request (public) ----------

export const requestPasswordResetDef = defineCallable({ schema: z.object({ loginId: z.string().max(300) }) }, async (data, req) => {
  const raw = data.loginId.trim().toLowerCase();
  await hitLimits([
    { key: `resetReq:ip:${clientIp(req)}`, max: 10, windowSeconds: 3600 },
    { key: `resetReq:id:${raw}`, max: 3, windowSeconds: 3600 },
  ]);
  // The login id (full address) or the login alias (9.14.7) names the account; lookup is two-way. An alias the holder
  // changed less than 72 hours ago is not accepted here (9.14.8 4: same answer).
  const loginId = normalizeLoginId(raw);
  const l = loginId ? await lookupAddress(loginId) : null;
  const o = l?.owner ?? null;
  const viaAlias = o?.kind === "alias";
  const found = !o ? null : !viaAlias ? o.user : loginAccountOf(l) && !aliasRecentlyChanged(o.user) ? o.user : null;
  if (found) {
    const id = found.accountId;
    const aliasRid = viaAlias ? o!.reservationId : null;
    await db.runTransaction(async (tx) => {
      const u = await getUserTx(tx, id);
      if (!u || u.status !== "active") return;
      if (viaAlias ? u.loginAlias?.reservationId !== aliasRid || aliasRecentlyChanged(u) : u.loginId !== loginId) return;
      const open = await tx.get(db.collection("registrationRequests").where("accountId", "==", id));
      const hasPending = open.docs.some((d) => d.get("kind") === "password_reset" && d.get("status") === "pending");
      if (hasPending) return;
      const approver = await resolveApproverTx(tx, u);
      const ref = db.collection("registrationRequests").doc();
      tx.create(ref, newResetRequest(u, approver, "self"));
      enqueueMail(tx, { type: "password_reset_request", to: [approver.recipient], data: { accountId: id, label: u.label } });
      writeAudit(tx, { action: "password_reset.request", actor: "claimant", target: `users/${id}`, details: { requestId: ref.id } });
    });
  }
  // Same answer whether or not the account exists (9.7 1).
  return { received: true };
});

function newResetRequest(u: UserDoc, approver: Awaited<ReturnType<typeof resolveApproverTx>>, source: "self" | "admin") {
  return {
    kind: "password_reset",
    source,
    accountId: u.accountId,
    accountType: u.accountType,
    scopeCode: u.scopeCode,
    label: u.label,
    committeeCode: approver.committeeCode,
    approverType: approver.approverType,
    approverAccountId: approver.approverAccountId,
    holderRound: u.holderRound,
    requestNo: 0,
    linkNo: 0,
    status: "pending",
    applicant: null,
    decision: null,
    delivery: null,
    escalatedAt: null,
    linkSentAt: null,
    completedAt: null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

// ---------- approve: shared writes ----------

interface ApproveInput {
  method: string;
  emailId?: string;
  recoveryEmail?: string;
}

interface ApproveReads {
  email: { id: string; email: string } | null;
  verifiedCount: number;
  prevRecoveryId: string | null;
}

async function readApproveTx(tx: Transaction, accountId: string, r: RegistrationRequestDoc | null, input: ApproveInput): Promise<ApproveReads> {
  const out: ApproveReads = { email: null, verifiedCount: 0, prevRecoveryId: null };
  if (input.emailId) {
    const e = await tx.get(notifyEmailsCol(accountId).doc(input.emailId));
    if (e.exists && e.get("status") === "verified") out.email = { id: e.id, email: String(e.get("email")) };
  } else {
    const all = await tx.get(notifyEmailsCol(accountId).where("status", "==", "verified"));
    out.verifiedCount = all.size;
  }
  if (r?.delivery?.kind === "recovery") out.prevRecoveryId = r.delivery.deliveryId;
  return out;
}

function approveWrites(
  tx: Transaction,
  s: StaffSession,
  me: UserDoc,
  u: UserDoc,
  requestId: string,
  r: Pick<RegistrationRequestDoc, "linkNo" | "accountId">,
  input: ApproveInput,
  x: ApproveReads,
): { delivered: "email" | "recovery_code"; patch: Record<string, unknown> } {
  const by = actorOf(s, me);
  const at = Timestamp.now();
  const linkNo = (r.linkNo ?? 0) + 1;
  if (x.prevRecoveryId) tx.update(recoveryRef(x.prevRecoveryId), { cancelled: true });
  if (input.emailId) {
    if (!x.email) invalid("delivery_email_invalid", "확인된 알림 이메일 중 하나를 골라 주세요.");
    // 9.14.8 4: for 72 hours after the holder changed the login alias, that address is not evidence for a reset.
    if (u.loginAlias && aliasRecentlyChanged(u) && u.loginAlias.email === normalizeEmail(x.email.email)) {
      precondition("recent_login_alias", "최근에 바꾼 로그인용 개인 이메일로는 재설정 링크를 보낼 수 없습니다. 다른 주소를 골라 주세요.");
    }
    const patch = {
      status: "approved",
      linkNo,
      decision: { by, method: input.method, reason: null, at },
      delivery: { kind: "email", email: x.email.email, emailId: x.email.id },
      linkSentAt: at,
      updatedAt: at,
    };
    enqueueMail(tx, {
      type: "password_reset_link",
      to: [{ kind: "address", email: x.email.email }],
      data: { accountId: u.accountId, link: resetLinkSpec(r, requestId, linkNo, u) },
    });
    return { delivered: "email", patch };
  }
  // Recovery address (9.7: only an admin, only when no verified notify email exists).
  if (s.accountType !== "admin") denied("admin_only");
  if (x.verifiedCount > 0) precondition("has_verified_email", "확인된 알림 이메일이 있으면 그중 하나를 골라야 합니다.");
  const email = normalizeEmail(input.recoveryEmail);
  if (!email) invalid("invalid_email");
  if (u.loginAlias && aliasRecentlyChanged(u) && u.loginAlias.email === email) {
    precondition("recent_login_alias", "최근에 바꾼 로그인용 개인 이메일로는 재설정할 수 없습니다.");
  }
  const deliveryRef = db.collection("recoveryDeliveries").doc();
  const code = randomDigits(6);
  tx.create(deliveryRef, {
    accountId: u.accountId,
    holderRound: u.holderRound,
    email,
    requestId,
    enteredBy: by,
    status: "pending",
    codeHash: hmacHex("recovery-code", deliveryRef.id, code),
    attempts: 0,
    expiresAt: Timestamp.fromMillis(Date.now() + RECOVERY_MINUTES * 60_000),
    cancelled: false,
    createdAt: at,
  });
  const patch = {
    status: "approved",
    linkNo,
    decision: { by, method: input.method, reason: null, at },
    delivery: { kind: "recovery", email, deliveryId: deliveryRef.id },
    updatedAt: at,
  };
  enqueueMail(tx, { type: "notify_email_code", to: [{ kind: "address", email }], data: { code, minutes: RECOVERY_MINUTES, accountId: u.accountId, purpose: "recovery" } });
  return { delivered: "recovery_code", patch };
}

const approveSchema = {
  method: z.string().trim().min(2).max(100).optional(),
  emailId: z.string().min(1).max(64).optional(),
  recoveryEmail: z.string().max(254).optional(),
};

// ---------- decidePasswordReset ----------

export const decidePasswordResetDef = defineCallable(
  {
    schema: z.object({
      requestId: z.string().min(1).max(64),
      decision: z.enum(["approve", "reject"]),
      reason: z.string().max(200).optional(),
      ...approveSchema,
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["chair", "admin"], recentAuthSeconds: REAUTH_SECONDS });
    if (data.decision === "approve" && !data.method) invalid("method_required", "확인 방법을 골라 주세요.");
    if (data.decision === "approve" && !data.emailId && !data.recoveryEmail) invalid("delivery_email_invalid");
    if (data.decision === "reject" && !isValidReason(data.reason ?? "")) invalid("reason_required");
    return db.runTransaction(async (tx) => {
      const r = (await tx.get(requestRef(data.requestId))).data() as RegistrationRequestDoc | undefined;
      if (!r || r.kind !== "password_reset") notFound("request_not_found");
      const me = await recheckStaffInTx(tx, s);
      await assertCanDecideTx(tx, s, r);
      const u = await getUserTx(tx, r.accountId);
      const x = data.decision === "approve" ? await readApproveTx(tx, r.accountId, r, data as ApproveInput) : null;
      if (r.status !== "pending" || !u || u.status !== "active" || u.holderRound !== r.holderRound) {
        precondition("request_not_pending", "이미 처리되었거나 바뀐 요청입니다.");
      }
      if (data.decision === "reject") {
        tx.update(requestRef(data.requestId), {
          status: "rejected",
          decision: { by: actorOf(s, me), method: data.method ?? null, reason: data.reason!.trim(), at: Timestamp.now() },
          updatedAt: FieldValue.serverTimestamp(),
        });
        writeAudit(tx, { action: "password_reset.reject", actor: { accountId: s.accountId, authUid: s.uid }, target: `users/${r.accountId}`, reason: data.reason!.trim() });
        return { status: "rejected" as const };
      }
      const { patch, delivered } = approveWrites(tx, s, me, u, data.requestId, r, data as ApproveInput, x!);
      tx.update(requestRef(data.requestId), patch);
      const res = { delivered };
      writeAudit(tx, {
        action: "password_reset.approve",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${r.accountId}`,
        details: { requestId: data.requestId, method: data.method, delivered: res.delivered },
      });
      return { status: "approved" as const, ...res };
    });
  },
);

// ---------- adminSendPasswordResetLink ----------

export const adminSendPasswordResetLinkDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), ...approveSchema }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    if (!data.method) invalid("method_required", "확인 방법을 골라 주세요.");
    if (!data.emailId && !data.recoveryEmail) invalid("delivery_email_invalid");
    await hitLimits([{ key: `resetReq:id:${id}`, max: 3, windowSeconds: 3600 }]);
    return db.runTransaction(async (tx) => {
      const me = await recheckStaffInTx(tx, s);
      const u = await getUserTx(tx, id);
      const x = await readApproveTx(tx, id, null, data as ApproveInput);
      if (!u || u.status !== "active") precondition("account_not_active", "사용 중인 계정에만 보낼 수 있습니다.");
      const ref = db.collection("registrationRequests").doc();
      const { patch, delivered } = approveWrites(tx, s, me, u, ref.id, { linkNo: 0, accountId: id }, data as ApproveInput, x);
      const base = newResetRequest(u, { approverType: "admin", approverAccountId: null, committeeCode: null, recipient: { kind: "admins" } }, "admin");
      tx.create(ref, { ...base, ...patch });
      const res = { delivered };
      writeAudit(tx, {
        action: "password_reset.admin_send",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${id}`,
        details: { requestId: ref.id, method: data.method, delivered: res.delivered },
      });
      return { requestId: ref.id, ...res };
    });
  },
);

// ---------- recovery address code (public) ----------

export const verifyRecoveryCodeDef = defineCallable(
  { schema: z.object({ loginId: z.string().max(300), code: z.string().max(12) }) },
  async (data, req) => {
    const raw = data.loginId.trim().toLowerCase();
    await hitLimits([
      { key: `recoveryCode:ip:${clientIp(req)}`, max: 10, windowSeconds: 3600 },
      { key: `recoveryCode:id:${raw}`, max: 10, windowSeconds: 3600 },
    ]);
    const loginId = normalizeLoginId(raw);
    const found = loginId ? await resolveLoginId(loginId) : null;
    if (!found) invalid("code_invalid", "확인 코드가 맞지 않습니다.");
    const id = found.accountId;
    const snap = await db.collection("recoveryDeliveries").where("accountId", "==", id).get();
    const cand = snap.docs
      .filter((d) => d.get("status") === "pending" && !d.get("cancelled") && (d.get("expiresAt") as Timestamp).toMillis() > Date.now())
      .sort((a, b) => (b.get("createdAt") as Timestamp).toMillis() - (a.get("createdAt") as Timestamp).toMillis())[0];
    if (!cand) invalid("code_invalid", "확인 코드가 맞지 않습니다.");
    const outcome = await db.runTransaction(async (tx) => {
      const d = (await tx.get(cand.ref)).data()!;
      const r = (await tx.get(requestRef(String(d.requestId)))).data() as RegistrationRequestDoc | undefined;
      const u = await getUserTx(tx, id);
      if (d.status !== "pending" || d.cancelled || (d.expiresAt as Timestamp).toMillis() <= Date.now()) return "code_expired" as const;
      if ((d.attempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return "code_locked" as const;
      if (hmacHex("recovery-code", cand.id, data.code.trim()) !== d.codeHash) {
        tx.update(cand.ref, { attempts: FieldValue.increment(1) });
        return "code_invalid" as const;
      }
      if (!r || r.status !== "approved" || r.delivery?.kind !== "recovery" || r.delivery.deliveryId !== cand.id || !u || u.status !== "active") {
        return "code_expired" as const;
      }
      tx.update(cand.ref, { status: "verified", codeHash: null, verifiedAt: FieldValue.serverTimestamp() });
      tx.update(requestRef(String(d.requestId)), { linkSentAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      enqueueMail(tx, {
        type: "password_reset_link",
        to: [{ kind: "address", email: String(d.email) }],
        data: { accountId: id, link: resetLinkSpec(r, String(d.requestId), r.linkNo, u) },
      });
      writeAudit(tx, { action: "password_reset.recovery_verified", actor: "claimant", target: `users/${id}`, details: { deliveryId: cand.id } });
      return "ok" as const;
    });
    if (outcome !== "ok") invalid(outcome, "확인 코드가 맞지 않습니다.");
    return { verified: true };
  },
);
