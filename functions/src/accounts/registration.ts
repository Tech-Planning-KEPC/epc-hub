// 9.5 담당자 등록 신청과 승인: applicant email codes, submitRegistration, decideRegistration, resendRegistrationLink,
// listRegistrationRequests, plus the daily helpers (3-day escalation, 7-day expiry) the jobs module calls.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { LIMITS } from "../shared/constants";
import { PATHS } from "../shared/urls";
import type { OneTimeLinkSpec } from "../shared/mailTypes";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied, invalid, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { actorOf, clientIp, recheckStaffInTx, requireAnonymous, requireStaff } from "../lib/session";
import { hmacHex, randomDigits, sha256Hex, verifyToken } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { isValidReason } from "../shared/claimRules";
import {
  ADMINS_RECIPIENT,
  epochOf,
  getUserTx,
  normalizeEmail,
  regEmailCheckRef,
  requestRef,
  userRef,
  type RegistrationRequestDoc,
  type UserDoc,
} from "./model";
import { assertCanDecideTx, canDecideSync, resolveApproverTx } from "./approvers";
import { RECOVERY_MINUTES, RESET_LINK_HOURS } from "./passwordReset";
import { initialChallengeRef, readPolicyTx, readReservationTx, voidLoginProofs } from "./loginIds";
import { challengeStillValid, type InitialChallengeDoc } from "./login";

export const REGISTRATION_LINK_HOURS = 72;
export const REGISTRATION_EXPIRE_DAYS = 7;
export const REAUTH_SECONDS = 300;

interface RegisterToken {
  a: string;
  r: number;
  n: number;
  /** initial-login challenge id, login id version and registration grant number (9.2 확인 증명의 수명). */
  c: string;
  v: number;
  g: number;
}

function readRegisterToken(token: string): RegisterToken {
  const p = verifyToken<{ p: string; exp: number; a: string; r: number; n: number; c: string; v: number; g: number }>(token, "register");
  if (!p || typeof p.a !== "string" || typeof p.c !== "string") denied("register_token_invalid");
  return { a: p.a, r: Number(p.r), n: Number(p.n), c: p.c, v: Number(p.v), g: Number(p.g) };
}

/**
 * The register token must still be backed by its USED challenge, which must still be the account's current one,
 * with holder round, request number, login id version and grant unchanged, the reservation two-way, and the
 * registration policy / mailbox handover valid NOW (stage 4 of 4). Reads only; returns the user and challenge.
 */
async function assertRegisterTokenTx(tx: Transaction, t: RegisterToken): Promise<{ u: UserDoc; c: InitialChallengeDoc }> {
  const c = (await tx.get(initialChallengeRef(t.c))).data() as InitialChallengeDoc | undefined;
  const u = await getUserTx(tx, t.a);
  const res = c ? await readReservationTx(tx, c.loginId) : null;
  const mode = await readPolicyTx(tx);
  if (!c || c.status !== "used" || c.accountId !== t.a || !res || !challengeStillValid(c, t.c, u, res, mode)) denied("register_token_invalid");
  if (c.holderRound !== t.r || c.registrationRequestNo !== t.n || c.loginIdVersion !== t.v || c.registrationGrantNo !== t.g) denied("register_token_invalid");
  return { u: u as UserDoc, c };
}

const checkId = (t: RegisterToken, email: string) => sha256Hex(`${t.a}|${t.r}|${t.n}|${email}`).slice(0, 40);

/** One-time registration-complete link spec for the mail module (signed at send time). */
export function registrationLinkSpec(accountId: string, requestId: string, u: Pick<UserDoc, "holderRound" | "credentialControl">, requestNo: number): OneTimeLinkSpec {
  return {
    purpose: "register_complete",
    path: PATHS.registerComplete,
    ttlDays: REGISTRATION_LINK_HOURS / 24,
    payload: { a: accountId, q: requestId, n: requestNo, r: u.holderRound, e: epochOf(u) },
  };
}

// ---------- applicant email codes ----------

export const sendRegistrationEmailCodeDef = defineCallable(
  { schema: z.object({ token: z.string().max(4096), email: z.string().max(254) }) },
  async (data, req) => {
    const anon = requireAnonymous(req);
    const t = readRegisterToken(data.token);
    const email = normalizeEmail(data.email);
    if (!email) invalid("invalid_email", "이메일 형식이 올바르지 않습니다.");
    await hitLimits([
      { key: `regCode:addr:${email}`, max: 5, windowSeconds: 3600 },
      { key: `regCode:ip:${clientIp(req)}`, max: 20, windowSeconds: 3600 },
      { key: `regCode:anon:${anon.uid}`, max: 10, windowSeconds: 3600 },
      { key: `regCode:all`, max: 500, windowSeconds: 86400 },
    ]);
    const id = checkId(t, email);
    const code = randomDigits(6);
    await db.runTransaction(async (tx) => {
      const { c } = await assertRegisterTokenTx(tx, t);
      if (email === c.loginId) precondition("login_email_already_verified", "로그인 메일은 이미 확인되었습니다.");
      tx.set(regEmailCheckRef(id), {
        accountId: t.a,
        holderRound: t.r,
        requestNo: t.n,
        email,
        codeHash: hmacHex("reg-email-code", id, code),
        expiresAt: Timestamp.fromMillis(Date.now() + LIMITS.emailCodeMinutes * 60_000),
        attempts: 0,
        verified: false,
        updatedAt: FieldValue.serverTimestamp(),
      });
      enqueueMail(tx, {
        type: "notify_email_code",
        to: [{ kind: "address", email }],
        data: { code, minutes: LIMITS.emailCodeMinutes, accountId: t.a },
      });
    });
    return { sent: true, minutes: LIMITS.emailCodeMinutes };
  },
);

export const verifyRegistrationEmailDef = defineCallable(
  { schema: z.object({ token: z.string().max(4096), email: z.string().max(254), code: z.string().max(12) }) },
  async (data, req) => {
    requireAnonymous(req);
    const t = readRegisterToken(data.token);
    const email = normalizeEmail(data.email);
    if (!email) invalid("invalid_email");
    const id = checkId(t, email);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(regEmailCheckRef(id));
      const d = snap.data();
      if (!d) return "code_invalid" as const;
      if (d.verified) return "ok" as const;
      if ((d.attempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return "code_locked" as const;
      if ((d.expiresAt as Timestamp).toMillis() <= Date.now()) return "code_expired" as const;
      if (hmacHex("reg-email-code", id, data.code.trim()) !== d.codeHash) {
        tx.update(regEmailCheckRef(id), { attempts: FieldValue.increment(1) });
        return "code_invalid" as const;
      }
      tx.update(regEmailCheckRef(id), { verified: true, codeHash: null, verifiedAt: FieldValue.serverTimestamp() });
      return "ok" as const;
    });
    if (outcome !== "ok") invalid(outcome, "확인 코드가 맞지 않습니다.");
    return { verified: true };
  },
);

// ---------- submitRegistration ----------

const nameSchema = z.string().trim().min(1).max(40);
const phoneSchema = z.string().trim().min(7).max(30);

export const submitRegistrationDef = defineCallable(
  {
    schema: z.object({
      token: z.string().max(4096),
      name: nameSchema,
      phone: phoneSchema,
      /** Extra personal addresses, each verified with a code; the login mail comes from the server record. */
      emails: z.array(z.string().max(254)).max(LIMITS.maxNotifyEmails).default([]),
    }),
  },
  async (data, req) => {
    requireAnonymous(req);
    const t = readRegisterToken(data.token);
    const typed = [...new Set(data.emails.map((e) => normalizeEmail(e)))];
    if (typed.some((e) => !e)) invalid("invalid_email");
    const requestId = db.collection("registrationRequests").doc().id;
    await db.runTransaction(async (tx) => {
      const { u, c } = await assertRegisterTokenTx(tx, t);
      // 9.2: the verified login mail is taken ONLY from the server's challenge record, never from the screen.
      const loginEmail = c.loginId;
      const personal = (typed as string[]).filter((e) => e !== loginEmail);
      const list = [loginEmail, ...personal];
      if (list.length > LIMITS.maxNotifyEmails) invalid("email_limit", "알림 이메일은 5개까지 등록할 수 있습니다.");
      const checks = await Promise.all(personal.map((e) => tx.get(regEmailCheckRef(checkId(t, e)))));
      if (checks.some((x) => x.get("verified") !== true)) precondition("email_not_verified", "확인하지 않은 이메일이 있습니다.");
      const approver = await resolveApproverTx(tx, u);
      const requestNo = (u.registrationRequestNo ?? 0) + 1;
      tx.update(userRef(u.accountId), {
        status: "pending_approval",
        registrationRequestNo: requestNo,
        holderName: data.name,
        holderPhone: data.phone,
        currentRegistrationRequestId: requestId,
      });
      const doc: Omit<RegistrationRequestDoc, "createdAt" | "updatedAt"> & Record<string, unknown> = {
        kind: "registration",
        source: "initial",
        accountId: u.accountId,
        accountType: u.accountType,
        scopeCode: u.scopeCode,
        label: u.label,
        committeeCode: approver.committeeCode,
        approverType: approver.approverType,
        approverAccountId: approver.approverAccountId,
        holderRound: u.holderRound,
        requestNo,
        linkNo: 0,
        status: "pending",
        applicant: { name: data.name, phone: data.phone, emails: list, loginEmail },
        initialChallengeId: t.c,
        loginIdVersion: c.loginIdVersion,
        decision: null,
        delivery: null,
        escalatedAt: null,
        linkSentAt: null,
        completedAt: null,
      };
      tx.create(requestRef(requestId), { ...doc, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      enqueueMail(tx, {
        type: "registration_request",
        to: [approver.recipient],
        data: { accountId: u.accountId, label: u.label, holderName: data.name },
      });
      writeAudit(tx, {
        action: "registration.submit",
        actor: "claimant",
        target: `users/${u.accountId}`,
        details: { requestId, holderRound: u.holderRound, name: data.name, loginIdVersion: c.loginIdVersion },
      });
    });
    return { requestId, status: "pending_approval" };
  },
);

// ---------- decideRegistration ----------

export const decideRegistrationDef = defineCallable(
  {
    schema: z.object({
      requestId: z.string().min(1).max(64),
      decision: z.enum(["approve", "reject"]),
      method: z.string().trim().max(100).optional(),
      deliveryEmail: z.string().max(254).optional(),
      reason: z.string().max(200).optional(),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["chair", "admin"], recentAuthSeconds: REAUTH_SECONDS });
    if (data.decision === "approve" && !(data.method && data.method.length >= 2)) invalid("method_required", "확인 방법을 골라 주세요.");
    if (data.decision === "reject" && !isValidReason(data.reason ?? "")) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
    const delivery = data.deliveryEmail ? normalizeEmail(data.deliveryEmail) : null;
    return db.runTransaction(async (tx) => {
      const rSnap = await tx.get(requestRef(data.requestId));
      const r = rSnap.data() as RegistrationRequestDoc | undefined;
      if (!r || r.kind !== "registration") notFound("request_not_found");
      const me = await recheckStaffInTx(tx, s);
      await assertCanDecideTx(tx, s, r);
      const u = await getUserTx(tx, r.accountId);
      if (r.status !== "pending" || !u || u.status !== "pending_approval" || u.registrationRequestNo !== r.requestNo || u.holderRound !== r.holderRound) {
        precondition("request_not_pending", "이미 처리되었거나 바뀐 신청입니다.");
      }
      const by = actorOf(s, me);
      const at = Timestamp.now();
      if (data.decision === "approve") {
        const emails = r.applicant?.emails ?? [];
        if (!delivery || !emails.includes(delivery)) invalid("delivery_email_invalid", "신청자가 확인한 주소 중 하나를 골라 주세요.");
        tx.update(requestRef(data.requestId), {
          status: "approved",
          decision: { by, method: data.method, reason: null, at },
          delivery: { kind: "email", email: delivery, emailId: null },
          linkSentAt: at,
          updatedAt: at,
        });
        enqueueMail(tx, {
          type: "registration_approved",
          to: [{ kind: "address", email: delivery }],
          data: { accountId: r.accountId, label: r.label, link: registrationLinkSpec(r.accountId, data.requestId, u, r.requestNo) },
        });
        writeAudit(tx, {
          action: "registration.approve",
          actor: { accountId: s.accountId, authUid: s.uid },
          target: `users/${r.accountId}`,
          details: { requestId: data.requestId, method: data.method, holderRound: r.holderRound, approverHolderName: me.holderName },
        });
        return { status: "approved" as const };
      }
      // Reject: the request dies; the account goes back to where it was before the request (9.5 2).
      const back = r.source === "reactivation" ? "disabled" : "unregistered";
      tx.update(userRef(r.accountId), {
        status: back,
        registrationRequestNo: (u.registrationRequestNo ?? 0) + 1,
        currentRegistrationRequestId: null,
        ...(back === "unregistered" ? { holderName: null, holderPhone: null } : {}),
        // 9.2: a rejection also voids the initial-login challenge the request was built on.
        ...voidLoginProofs(tx, u, { checks: false }),
      });
      tx.update(requestRef(data.requestId), {
        status: "rejected",
        decision: { by, method: data.method ?? null, reason: data.reason!.trim(), at },
        updatedAt: at,
      });
      for (const email of r.applicant?.emails ?? []) {
        enqueueMail(tx, { type: "registration_rejected", to: [{ kind: "address", email }], data: { accountId: r.accountId, reason: data.reason!.trim() } });
      }
      writeAudit(tx, {
        action: "registration.reject",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${r.accountId}`,
        reason: data.reason!.trim(),
        details: { requestId: data.requestId },
      });
      return { status: "rejected" as const };
    });
  },
);

// ---------- resendRegistrationLink ----------

export const resendRegistrationLinkDef = defineCallable(
  { schema: z.object({ requestId: z.string().min(1).max(64), deliveryEmail: z.string().max(254).optional() }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["chair", "admin"] });
    await db.runTransaction(async (tx) => {
      const r = (await tx.get(requestRef(data.requestId))).data() as RegistrationRequestDoc | undefined;
      if (!r || r.kind !== "registration") notFound("request_not_found");
      await recheckStaffInTx(tx, s);
      await assertCanDecideTx(tx, s, r);
      const u = await getUserTx(tx, r.accountId);
      if (r.status !== "approved" || !u || u.status !== "pending_approval" || u.registrationRequestNo !== r.requestNo) {
        precondition("request_not_approved", "링크를 다시 보낼 수 없는 신청입니다.");
      }
      const emails = r.applicant?.emails ?? [];
      const email = data.deliveryEmail ? normalizeEmail(data.deliveryEmail) : r.delivery?.email ?? null;
      if (!email || !emails.includes(email)) invalid("delivery_email_invalid");
      const requestNo = r.requestNo + 1; // older links die (5.4 registrationRequestNo)
      tx.update(userRef(r.accountId), { registrationRequestNo: requestNo });
      tx.update(requestRef(data.requestId), {
        requestNo,
        delivery: { kind: "email", email, emailId: null },
        linkSentAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      enqueueMail(tx, {
        type: "registration_approved",
        to: [{ kind: "address", email }],
        data: { accountId: r.accountId, label: r.label, link: registrationLinkSpec(r.accountId, data.requestId, u, requestNo) },
      });
      writeAudit(tx, {
        action: "registration.resend_link",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${r.accountId}`,
        details: { requestId: data.requestId },
      });
    });
    return { sent: true };
  },
);

// ---------- listRegistrationRequests ----------

export const listRegistrationRequestsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { types: ["chair", "admin"] });
  // Only open requests are read (the daily job moves dead approved resets to `expired`), so the window holds the
  // whole inbox; both filters are equality/in only and are served by single-field indexes.
  const open = db.collection("registrationRequests").where("status", "in", ["pending", "approved"]);
  const q = s.accountType === "chair" ? open.where("approverAccountId", "==", s.accountId) : open;
  const snap = await q.limit(500).get();
  const docs = snap.docs
    .map((d) => ({ id: d.id, r: d.data() as RegistrationRequestDoc }))
    .filter((x) => x.r.status === "pending" || x.r.status === "approved")
    // A chair only sees requests routed to the chair (not those that went to admins while the chair was inactive).
    .filter((x) => s.accountType !== "chair" || x.r.approverType === "chair");
  const chairIds = [...new Set(docs.map((x) => x.r.approverAccountId).filter((x): x is string => !!x))];
  const chairs = chairIds.length ? await db.getAll(...chairIds.map((id) => userRef(id))) : [];
  const chairActive = new Map(chairs.map((c) => [c.id, c.get("status") === "active"]));
  const out = [];
  for (const { id, r } of docs) {
    const canDecide = canDecideSync(s, r, chairActive.get(r.approverAccountId ?? "") ?? false);
    let accountEmails: { emailId: string; email: string }[] = [];
    if (r.kind === "password_reset" && r.status === "pending" && canDecide) {
      const es = await db.collection(`users/${r.accountId}/notifyEmails`).where("status", "==", "verified").get();
      accountEmails = es.docs.map((e) => ({ emailId: e.id, email: String(e.get("email")) }));
    }
    out.push({
      requestId: id,
      kind: r.kind,
      source: r.source,
      accountId: r.accountId,
      label: r.label,
      accountType: r.accountType,
      status: r.status,
      applicant: r.applicant,
      createdAt: r.createdAt?.toMillis() ?? null,
      linkSentAt: r.linkSentAt?.toMillis() ?? null,
      deliveryEmail: r.delivery?.email ?? null,
      escalated: !!r.escalatedAt,
      approverType: r.approverType,
      approverAccountId: r.approverAccountId,
      canDecide,
      accountEmails,
    });
  }
  out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return { requests: out };
});

// ---------- daily helpers (called by the jobs module's dailyJobs) ----------

/** 9.5: requests for dept accounts not decided by the chair in 3 days go to the admins (mail registration_escalated). */
export async function escalateStaleRegistrations(nowMs = Date.now()): Promise<number> {
  const snap = await db.collection("registrationRequests").where("status", "==", "pending").get();
  let n = 0;
  for (const d of snap.docs) {
    const r = d.data() as RegistrationRequestDoc;
    if (r.approverType !== "chair" || r.escalatedAt || nowMs - r.createdAt.toMillis() < 3 * 86400_000) continue;
    await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data() as RegistrationRequestDoc | undefined;
      if (!cur || cur.status !== "pending" || cur.escalatedAt) return;
      const chair = cur.approverAccountId ? await getUserTx(tx, cur.approverAccountId) : null;
      tx.update(d.ref, { escalatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      enqueueMail(tx, {
        type: "registration_escalated",
        to: [ADMINS_RECIPIENT],
        cc: chair && chair.status === "active" ? [{ kind: "account", accountId: chair.accountId, holderRound: chair.holderRound }] : [],
        data: { accountId: cur.accountId, kind: cur.kind },
        dedupeKey: `registration_escalated:${d.id}`,
      });
      n++;
    });
  }
  return n;
}

/** Extra time after a reset link's nominal 1 h life: the link is signed when the mail is SENT, which can be later. */
export const RESET_EXPIRE_GRACE_MS = 24 * 3600_000;

/**
 * When an APPROVED password_reset request is certainly dead (9.7): the link lives RESET_LINK_HOURS from sending,
 * an unverified recovery code RECOVERY_MINUTES from approval. null = keep (pending, or not yet due).
 */
export function resetRequestDeadline(r: Pick<RegistrationRequestDoc, "kind" | "status" | "linkSentAt" | "decision" | "delivery" | "updatedAt">): number | null {
  if (r.kind !== "password_reset" || r.status !== "approved") return null;
  const sent = r.linkSentAt?.toMillis?.() ?? null;
  if (sent != null) return sent + RESET_LINK_HOURS * 3600_000 + RESET_EXPIRE_GRACE_MS;
  const at = r.decision?.at?.toMillis?.() ?? r.updatedAt?.toMillis?.() ?? null;
  if (at == null) return null;
  return at + (r.delivery?.kind === "recovery" ? RECOVERY_MINUTES * 60_000 : RESET_LINK_HOURS * 3600_000) + RESET_EXPIRE_GRACE_MS;
}

/**
 * 9.5: a registration not completed within 7 days of the request is void; the account goes back (unregistered).
 * 9.7: an approved password reset whose link (or recovery code) can no longer be used becomes `expired`, so dead
 * cards leave the approvers' inbox.
 */
export async function expireStaleRegistrations(nowMs = Date.now()): Promise<number> {
  const snap = await db.collection("registrationRequests").where("status", "in", ["pending", "approved"]).get();
  let n = 0;
  for (const d of snap.docs) {
    const r = d.data() as RegistrationRequestDoc;
    if (r.kind === "password_reset") {
      const due = resetRequestDeadline(r);
      if (due == null || due > nowMs) continue;
      await db.runTransaction(async (tx) => {
        const cur = (await tx.get(d.ref)).data() as RegistrationRequestDoc | undefined;
        if (!cur) return;
        const curDue = resetRequestDeadline(cur);
        if (curDue == null || curDue > nowMs) return;
        tx.update(d.ref, { status: "expired", updatedAt: FieldValue.serverTimestamp() });
        if (cur.delivery?.kind === "recovery") tx.update(db.doc(`recoveryDeliveries/${cur.delivery.deliveryId}`), { cancelled: true });
        writeAudit(tx, { action: "password_reset.expire", actor: "system", target: `users/${cur.accountId}`, details: { requestId: d.id } });
        n++;
      });
      continue;
    }
    if (r.kind !== "registration" || nowMs - r.createdAt.toMillis() < REGISTRATION_EXPIRE_DAYS * 86400_000) continue;
    await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data() as RegistrationRequestDoc | undefined;
      if (!cur || (cur.status !== "pending" && cur.status !== "approved")) return;
      const u = await getUserTx(tx, cur.accountId);
      expireRequestWrites(tx, d.id, cur, u);
      n++;
    });
  }
  return n;
}

function expireRequestWrites(tx: Transaction, id: string, r: RegistrationRequestDoc, u: UserDoc | null) {
  tx.update(requestRef(id), { status: "expired", updatedAt: FieldValue.serverTimestamp() });
  if (u && u.status === "pending_approval" && u.registrationRequestNo === r.requestNo && u.holderRound === r.holderRound) {
    const back = r.source === "reactivation" ? "disabled" : "unregistered";
    tx.update(userRef(u.accountId), {
      status: back,
      registrationRequestNo: (u.registrationRequestNo ?? 0) + 1,
      currentRegistrationRequestId: null,
      ...(back === "unregistered" ? { holderName: null, holderPhone: null } : {}),
    });
  }
  writeAudit(tx, { action: "registration.expire", actor: "system", target: `users/${r.accountId}`, details: { requestId: id } });
}
