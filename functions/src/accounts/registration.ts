// 9.14.4 새 등록 절차 (Q62) with 9.14.9 (one personal email per account) and 9.14.10 B (two-address approval, approval
// generation, deadlines, squatting defenses). Replaces the initial login of 9.2 and the reissue of 9.3.
//
//   getLoginStage (login.ts) -> "register"
//   sendRegistrationEmailCode -> verifyRegistrationEmailCode (code proof; address conflicts are revealed only here)
//   submitRegistration (pending alias reservation + status pending_approval, one transaction)
//   decideRegistration (approve: two links bound to approvalGen / reject / reject_reopen / resend)
//   completeRegistration (credentialFns -> credentialOps; registration hooks below)
//
// Reactivation requests (9.12, source "reactivation", lifecycle.ts) keep their single-link approval here.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { LIMITS } from "../shared/constants";
import { PATHS } from "../shared/urls";
import type { OneTimeLinkSpec } from "../shared/mailTypes";
import type { Actor } from "../shared/types";
import { normalizeUsPhone } from "../shared/phone";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { actorOf, clientIp, recheckStaffInTx, requireAnonymous, requireStaff, type StaffSession } from "../lib/session";
import { hmacHex, randomDigits, sha256Hex } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { isValidReason } from "../shared/claimRules";
import {
  ADMINS_RECIPIENT,
  committeeOfScope,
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
import { handoverValid, normalizeLoginId, readPolicy, readPolicyTx, registrationBlock, resolveLoginId } from "./loginIds";
import {
  conflictOf,
  lookupAddressTx,
  loginIdDocRef,
  prepareActivateAliasTx,
  prepareReleaseAliasTx,
  prepareReserveAliasTx,
  type ActivateAliasResult,
  type AddressConflict,
  type ReleaseResult,
} from "./addressReservations";
import { expireReleaseRequests } from "./releaseRequests";

export const REGISTRATION_LINK_HOURS = 72;
/** 9.14.10 B: a request not approved within 7 days of submission is void. */
export const REGISTRATION_PENDING_DAYS = 7;
/** 9.14.10 B: an approved request not completed within 7 days of approval is void (a resend does not extend it). */
export const REGISTRATION_COMPLETE_DAYS = 7;
/** @deprecated use REGISTRATION_PENDING_DAYS. */
export const REGISTRATION_EXPIRE_DAYS = REGISTRATION_PENDING_DAYS;
export const REAUTH_SECONDS = 300;

const DAY_MS = 86400_000;

// ---------- shapes ----------

/** How the approver confirmed the personal email is the real holder's (9.14.10 B). */
export const PERSONAL_CHECK_METHODS = ["in_person", "church_phone", "other"] as const;
export type PersonalCheckMethod = (typeof PERSONAL_CHECK_METHODS)[number];

/** Frozen at approval (approval generation, 9.14.10 B): both addresses, the handover and the reservation. */
export interface RegistrationApproval {
  gen: number;
  accountEmail: string;
  personalEmail: string;
  /** The mailbox handover the account email was approved on (enforce mode); null in dev_open. */
  handover: { kind: string; holderRound: number; loginIdVersion: number; loginId: string; confirmedAtMs: number } | null;
  accountEmailMethod: string;
  personalEmailMethod: PersonalCheckMethod;
  personalEmailNote: string | null;
  /** The pending alias reservation (null when the personal email IS the account email). */
  reservationId: string | null;
  approvedAt: Timestamp;
  /** Completion deadline: approval + 7 days, never extended. */
  completeBy: Timestamp;
}

/** registrationRequests/{accountId}_{requestNo} for new registrations (9.14.5). */
export type RegDoc = RegistrationRequestDoc & {
  applicant: { name: string; phone: string; emails: string[]; loginEmail?: string | null; memberNo?: string; personalEmail?: string } | null;
  emailCheckId?: string;
  alias?: { email: string; keyHash: string; reservationId: string | null; sameAsPrimary: boolean };
  pendingUntil?: Timestamp;
  /** +1 on every approval / resend; links carry it (payload g). Reactivation requests use it too. */
  approvalGen?: number;
  approval?: RegistrationApproval | null;
  /** Reactivation only: the link address the admin picked. */
  cancelCause?: string | null;
};

/** registrationEmailChecks/{checkId}: the code proof (9.14.10 B 선점 대응). */
export interface RegEmailCheckDoc {
  accountId: string;
  holderRound: number;
  loginIdVersion: number;
  /** users.registrationRequestNo when the code was sent; the submit uses requestNo + 1. */
  requestNo: number;
  email: string;
  keyHash: string;
  anonUid: string;
  codeHash: string | null;
  expiresAt: Timestamp;
  attempts: number;
  status: "pending" | "verified" | "used" | "void";
  /** Snapshot of the owner when the code was verified (for requestAccountRelease). Never returned as is. */
  conflict: (AddressConflict & { reservationId: string | null }) | null;
  createdAt?: unknown;
  verifiedAt?: unknown;
}

/** What a verified mailbox owner may learn about the conflicting account (9.14.9: no holder data). */
export interface PublicConflict {
  label: string;
  accountType: string;
  committeeName: string | null;
  state: "active" | "pending";
}

const isNewRegistration = (r: RegDoc) => r.kind === "registration" && r.source === "initial" && !!r.alias;

export const registrationRequestId = (accountId: string, requestNo: number) => `${accountId}_${requestNo}`;

/** One-time registration-complete link spec (signed at send time). `k`: "a" account email, "p" personal email. */
export function registrationLinkSpec(accountId: string, requestId: string, u: Pick<UserDoc, "holderRound" | "credentialControl">, requestNo: number, gen: number, k: "a" | "p"): OneTimeLinkSpec {
  return {
    purpose: "register_complete",
    path: PATHS.registerComplete,
    ttlDays: REGISTRATION_LINK_HOURS / 24,
    payload: { a: accountId, q: requestId, n: requestNo, r: u.holderRound, e: epochOf(u), g: gen, k },
  };
}

const plainActor = (s: StaffSession, me: Pick<UserDoc, "holderRound" | "holderName">): Actor => {
  // 9.14.10 D: account audit records keep the account, holder round, action and time, not the name.
  const a = actorOf(s, me as UserDoc);
  return { ...a, holderName: null };
};

async function publicConflictTx(tx: Transaction, c: AddressConflict, state: PublicConflict["state"]): Promise<PublicConflict> {
  const cc = c.accountType === "chair" ? c.scopeCode : c.accountType === "dept" ? committeeOfScope(c.scopeCode) : null;
  const name = cc ? ((await tx.get(db.doc(`committees/${cc}`))).get("name") as string | undefined) ?? null : null;
  return { label: c.label, accountType: c.accountType, committeeName: name, state };
}

const conflictState = (c: AddressConflict): PublicConflict["state"] => (c.state === "pending" || c.accountStatus === "pending_approval" ? "pending" : "active");

/** The account a registration may start on: the PRIMARY login id of an unregistered account, policy permitting. */
function assertRegistrable(u: UserDoc | null, loginId: string, mode: Awaited<ReturnType<typeof readPolicyTx>>): asserts u is UserDoc {
  if (!u || u.loginId !== loginId) precondition("registration_not_open", "등록 신청을 받을 수 없는 계정입니다.");
  if (u.status === "pending_approval") precondition("already_pending", "이미 신청이 접수되어 있습니다. 승인을 기다려 주세요.");
  if (u.status !== "unregistered") precondition("registration_not_open", "등록 신청을 받을 수 없는 계정입니다.");
  const block = registrationBlock(mode, u);
  if (block) precondition("registration_blocked", "지금은 이 계정의 등록 신청을 받을 수 없습니다. 관리자에게 문의해 주세요.", { block });
}

/** The proof is bound to account, holder round, login id version, request number, address and anonymous session. */
function proofMatches(c: RegEmailCheckDoc | undefined, u: UserDoc | null, anonUid: string): c is RegEmailCheckDoc {
  return (
    !!c &&
    !!u &&
    c.anonUid === anonUid &&
    c.accountId === u.accountId &&
    c.holderRound === u.holderRound &&
    c.loginIdVersion === (u.loginIdVersion ?? 0) &&
    c.requestNo === (u.registrationRequestNo ?? 0)
  );
}

const checkIdSchema = z.string().regex(/^[A-Za-z0-9]{20}$/);
export const regCodeHash = (checkId: string, code: string) => hmacHex("reg-email-code", checkId, code);

// ---------- personal email code ----------

export const sendRegistrationEmailCodeDef = defineCallable(
  { schema: z.object({ loginId: z.string().max(300), email: z.string().max(254) }) },
  async (data, req) => {
    const anon = requireAnonymous(req);
    const loginId = normalizeLoginId(data.loginId);
    if (!loginId) invalid("invalid_login_id");
    const email = normalizeLoginId(data.email);
    if (!email) invalid("invalid_email", "이메일 형식이 올바르지 않습니다.");
    await hitLimits([
      { key: `regCode:addr:${email}`, max: 5, windowSeconds: 3600 },
      { key: `regCode:ip:${clientIp(req)}`, max: 10, windowSeconds: 3600 },
      { key: `regCode:anon:${anon.uid}`, max: 5, windowSeconds: 3600 },
      { key: `regCode:all`, max: 500, windowSeconds: 86400 },
    ]);
    const found = await resolveLoginId(loginId);
    await hitLimits([{ key: `regCode:acct:${found?.accountId ?? `in:${loginId}`}`, max: 10, windowSeconds: 86400 }]);
    const checkId = db.collection("registrationEmailChecks").doc().id;
    const code = randomDigits(6);
    await db.runTransaction(async (tx) => {
      const u = found ? await getUserTx(tx, found.accountId) : null;
      const mode = await readPolicyTx(tx);
      assertRegistrable(u, loginId, mode);
      // Same answer whether or not the address is taken (9.14.9 코드 발송 단계는 같은 응답).
      const doc: RegEmailCheckDoc = {
        accountId: u.accountId,
        holderRound: u.holderRound,
        loginIdVersion: u.loginIdVersion ?? 0,
        requestNo: u.registrationRequestNo ?? 0,
        email,
        keyHash: sha256Hex(email),
        anonUid: anon.uid,
        codeHash: regCodeHash(checkId, code),
        expiresAt: Timestamp.fromMillis(Date.now() + LIMITS.emailCodeMinutes * 60_000),
        attempts: 0,
        status: "pending",
        conflict: null,
        createdAt: FieldValue.serverTimestamp(),
      };
      tx.create(regEmailCheckRef(checkId), doc);
      enqueueMail(tx, {
        type: "notify_email_code",
        to: [{ kind: "address", email }],
        data: { code, minutes: LIMITS.emailCodeMinutes, purpose: "registration" },
      });
    });
    return { checkId, minutes: LIMITS.emailCodeMinutes };
  },
);

type VerifyOutcome = { ok: true; conflict: PublicConflict | null } | { ok: false; reason: "check_invalid" | "code_invalid" | "code_expired" | "code_locked" };

/**
 * Checks the 6-digit code. Only AFTER the code is right does it look the address up (9.14.9 언제 알려 주나): a valid
 * owner other than this account is a conflict (label, role, committee, state only). Stale alias slots are deleted here.
 * Calling again with the same proof returns the current answer (lost response).
 */
export const verifyRegistrationEmailCodeDef = defineCallable(
  { schema: z.object({ checkId: checkIdSchema, code: z.string().max(12) }) },
  async (data, req) => {
    const anon = requireAnonymous(req);
    await hitLimits([{ key: `regVerify:ip:${clientIp(req)}`, max: 60, windowSeconds: 3600 }]);
    const ref = regEmailCheckRef(data.checkId);
    const out: VerifyOutcome = await db.runTransaction(async (tx) => {
      const c = (await tx.get(ref)).data() as RegEmailCheckDoc | undefined;
      const u = c ? await getUserTx(tx, c.accountId) : null;
      if (!proofMatches(c, u, anon.uid) || u!.status !== "unregistered") return { ok: false, reason: "check_invalid" } as const;
      if (c.status !== "pending" && c.status !== "verified") return { ok: false, reason: "check_invalid" } as const;
      if (c.status === "pending") {
        if ((c.attempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return { ok: false, reason: "code_locked" } as const;
        if (c.expiresAt.toMillis() <= Date.now()) return { ok: false, reason: "code_expired" } as const;
        if (!c.codeHash || regCodeHash(data.checkId, data.code.trim()) !== c.codeHash) {
          tx.update(ref, { attempts: FieldValue.increment(1) });
          return { ok: false, reason: "code_invalid" } as const;
        }
      }
      const l = (await lookupAddressTx(tx, c.email))!;
      const o = l.owner;
      const conflict = o && o.accountId !== c.accountId ? conflictOf(o) : null;
      const pub = conflict ? await publicConflictTx(tx, conflict, conflictState(conflict)) : null;
      // ---- writes ----
      if (l.stale && l.reservation?.kind === "alias") tx.delete(loginIdDocRef(l.key));
      tx.update(ref, {
        status: "verified",
        codeHash: null,
        conflict: conflict ? { ...conflict, reservationId: o!.reservationId } : null,
        ...(c.status === "pending" ? { verifiedAt: FieldValue.serverTimestamp() } : {}),
      });
      return { ok: true, conflict: pub };
    });
    if (!out.ok) {
      if (out.reason === "check_invalid") precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
      invalid(out.reason, "확인 코드가 맞지 않습니다.");
    }
    return { verified: true, conflict: out.conflict };
  },
);

// ---------- submitRegistration ----------

const nameSchema = z.string().trim().min(1).max(40);
const memberNoSchema = z.string().trim().regex(/^\d{1,10}$/);

export const submitRegistrationDef = defineCallable(
  {
    schema: z.object({
      checkId: checkIdSchema,
      name: nameSchema,
      memberNo: z.string().max(20),
      phone: z.string().max(40),
    }),
  },
  async (data, req) => {
    const anon = requireAnonymous(req);
    const memberNo = memberNoSchema.safeParse(data.memberNo);
    if (!memberNo.success) invalid("invalid_member_no", "교인번호는 숫자 1~10자리입니다.");
    const phone = normalizeUsPhone(data.phone);
    if (!phone) invalid("invalid_phone", "미국 전화번호 형식이 아닙니다.");
    const pre = (await regEmailCheckRef(data.checkId).get()).data() as RegEmailCheckDoc | undefined;
    await hitLimits([
      { key: `regSubmit:ip:${clientIp(req)}`, max: 10, windowSeconds: 3600 },
      { key: `regSubmit:anon:${anon.uid}`, max: 5, windowSeconds: 3600 },
      { key: `regSubmit:all`, max: 500, windowSeconds: 86400 },
      ...(pre ? [{ key: `regSubmit:acct:${pre.accountId}`, max: 3, windowSeconds: 86400 }, { key: `regSubmit:addr:${pre.email}`, max: 5, windowSeconds: 86400 }] : []),
    ]);
    if (!pre) precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
    type SubmitOut = { ok: true } | { ok: false; conflict: PublicConflict };
    const out: SubmitOut = await db.runTransaction(async (tx) => {
      const cRef = regEmailCheckRef(data.checkId);
      const c = (await tx.get(cRef)).data() as RegEmailCheckDoc | undefined;
      const u0 = c ? await getUserTx(tx, c.accountId) : null;
      const mode = await readPolicyTx(tx);
      if (u0?.status === "pending_approval" && c?.accountId === u0.accountId) precondition("already_pending", "이미 신청이 접수되어 있습니다. 승인을 기다려 주세요.");
      if (!proofMatches(c, u0, anon.uid) || c.status !== "verified") precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
      assertRegistrable(u0, u0!.loginId ?? "", mode);
      const u = u0!;
      const requestNo = (u.registrationRequestNo ?? 0) + 1;
      const requestId = registrationRequestId(u.accountId, requestNo);
      const approver = await resolveApproverTx(tx, u);
      // Checked again in the reservation transaction (9.14.9): two simultaneous requests for one address, one wins.
      const res = await prepareReserveAliasTx(tx, { accountId: u.accountId, address: c.email, requestId, expectHolderRound: c.holderRound });
      if (!res.ok) {
        if (res.reason === "taken") return { ok: false, conflict: await publicConflictTx(tx, res.conflict, conflictState(res.conflict)) };
        precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
      }
      // ---- writes ----
      res.apply();
      tx.update(cRef, { status: "used", usedAt: FieldValue.serverTimestamp(), requestId });
      tx.update(userRef(u.accountId), {
        status: "pending_approval",
        registrationRequestNo: requestNo,
        holderName: data.name,
        holderPhone: phone,
        holderMemberNo: memberNo.data,
        currentRegistrationRequestId: requestId,
      });
      const now = Date.now();
      const doc: Omit<RegDoc, "createdAt" | "updatedAt"> = {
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
        // emails: the personal email only (it becomes the verified notify email at completion; the account email is
        // not added automatically, 9.14.4 4)).
        applicant: { name: data.name, phone, memberNo: memberNo.data, personalEmail: c.email, emails: [c.email], loginEmail: null },
        emailCheckId: data.checkId,
        alias: { email: c.email, keyHash: res.keyHash, reservationId: res.reservationId, sameAsPrimary: res.sameAsPrimary },
        loginIdVersion: u.loginIdVersion ?? 0,
        pendingUntil: Timestamp.fromMillis(now + REGISTRATION_PENDING_DAYS * DAY_MS),
        approvalGen: 0,
        approval: null,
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
      // Receipt notice to the account email: applicant name only (9.14.10 B 메일 내용).
      if (u.loginId) {
        enqueueMail(tx, {
          type: "registration_received",
          to: [{ kind: "address", email: u.loginId }],
          data: { accountId: u.accountId, label: u.label, applicantName: data.name },
        });
      }
      writeAudit(tx, {
        action: "registration.submit",
        actor: "claimant",
        target: `users/${u.accountId}`,
        details: { requestId, holderRound: u.holderRound, loginIdVersion: u.loginIdVersion ?? 0, emailKey: res.keyHash, sameAsPrimary: res.sameAsPrimary },
      });
      return { ok: true };
    });
    if (!out.ok) precondition("email_taken", "이미 등록된 이메일 주소입니다.", { conflict: out.conflict });
    // No internal request id in the public answer (9.14.10 B).
    return { status: "pending_approval" as const };
  },
);

// ---------- shared reject / expire writes ----------

interface CloseReads {
  r: RegDoc;
  u: UserDoc | null;
  release: ReleaseResult | null;
  /** The request is still the account's live one (status and numbers line up). */
  live: boolean;
}

/** READS for closing (reject / expire / supersede) a registration request. */
export async function prepareCloseRegistrationTx(tx: Transaction, requestId: string): Promise<CloseReads | null> {
  const r = (await tx.get(requestRef(requestId))).data() as RegDoc | undefined;
  if (!r || r.kind !== "registration") return null;
  const u = await getUserTx(tx, r.accountId);
  const a = r.alias;
  const release = a?.reservationId ? await prepareReleaseAliasTx(tx, { accountId: r.accountId, keyHash: a.keyHash, reservationId: a.reservationId }) : null;
  const live = !!u && u.status === "pending_approval" && u.registrationRequestNo === r.requestNo && u.holderRound === r.holderRound;
  return { r, u, release, live };
}

/** WRITES: close the request with `status`, put the account back, release the pending alias (exact reservationId). */
function closeRegistrationWrites(tx: Transaction, requestId: string, x: CloseReads, status: "rejected" | "expired" | "superseded", extra: Record<string, unknown> = {}) {
  tx.update(requestRef(requestId), { status, updatedAt: FieldValue.serverTimestamp(), ...extra });
  if (x.live && x.u) {
    const back = x.r.source === "reactivation" ? "disabled" : "unregistered";
    tx.update(userRef(x.u.accountId), {
      status: back,
      registrationRequestNo: (x.u.registrationRequestNo ?? 0) + 1,
      currentRegistrationRequestId: null,
      ...(back === "unregistered" ? { holderName: null, holderPhone: null, holderMemberNo: null } : {}),
    });
  }
  x.release?.apply();
}

/** Addresses an applicant is told at (rejection): the personal email and the account email (new registrations). */
function applicantAddresses(r: RegDoc, u: UserDoc | null): string[] {
  if (isNewRegistration(r)) return [...new Set([r.applicant?.personalEmail ?? r.alias!.email, ...(u?.loginId ? [u.loginId] : [])])];
  return r.applicant?.emails ?? [];
}

/**
 * Reject an open registration request (used by decideRegistration and by decideReleaseRequest "그 신청 반려").
 * Caller has done every read (x from prepareCloseRegistrationTx) and the permission check.
 */
export function rejectRegistrationWrites(tx: Transaction, requestId: string, x: CloseReads, by: Actor, reason: string, cause: "reject" | "reject_reopen" | "release_request") {
  closeRegistrationWrites(tx, requestId, x, "rejected", { decision: { by, method: null, reason, at: Timestamp.now() }, rejectCause: cause });
  for (const email of applicantAddresses(x.r, x.u)) {
    enqueueMail(tx, { type: "registration_rejected", to: [{ kind: "address", email }], data: { accountId: x.r.accountId, label: x.r.label, reason } });
  }
  writeAudit(tx, {
    action: "registration.reject",
    actor: { accountId: by.accountId, authUid: by.authUid },
    target: `users/${x.r.accountId}`,
    reason,
    details: { requestId, cause, holderRound: x.r.holderRound },
  });
}

/** rateLimits doc of a key (lib/rateLimit hashing). */
const rateLimitRef = (key: string) => db.doc(`rateLimits/${sha256Hex(key).slice(0, 40)}`);

// ---------- decideRegistration ----------

const decideSchema = z.object({
  requestId: z.string().min(1).max(120),
  decision: z.enum(["approve", "reject", "reject_reopen", "resend"]),
  /** New registrations: how the personal email was confirmed. Reactivation: free text (9.12). */
  method: z.string().trim().max(100).optional(),
  methodNote: z.string().trim().max(100).optional(),
  /** [개인 이메일 확인함] (9.14.10 B). */
  personalEmailChecked: z.boolean().optional(),
  /** Reactivation only: one of the account's verified notify emails. */
  deliveryEmail: z.string().max(254).optional(),
  reason: z.string().max(200).optional(),
});

interface AliveReads {
  mode: Awaited<ReturnType<typeof readPolicyTx>>;
  slotOk: boolean;
}

/** The reservation the request holds is still exactly the account's pending alias. Reads the slot. */
async function readAliveTx(tx: Transaction, r: RegDoc): Promise<AliveReads> {
  const mode = await readPolicyTx(tx);
  let slotOk = true;
  if (r.alias && !r.alias.sameAsPrimary) {
    const l = await lookupAddressTx(tx, r.alias.email);
    const o = l?.owner;
    slotOk = !!o && o.accountId === r.accountId && o.kind === "alias" && o.state === "pending" && o.reservationId === r.alias.reservationId;
  }
  return { mode, slotOk };
}

/** Request and account still line up (status, request number, holder round, login id version for new ones). */
function requestAlive(r: RegDoc, u: UserDoc | null): u is UserDoc {
  if (!u || u.status !== "pending_approval" || u.registrationRequestNo !== r.requestNo || u.holderRound !== r.holderRound) return false;
  if (isNewRegistration(r) && (u.loginIdVersion ?? 0) !== (r.loginIdVersion ?? 0)) return false;
  return true;
}

function sendRegistrationLinks(tx: Transaction, requestId: string, r: RegDoc, u: UserDoc, gen: number, addresses: { account: string; personal: string }) {
  const one = addresses.account === addresses.personal;
  const send = (email: string, k: "a" | "p") =>
    enqueueMail(tx, {
      type: "registration_approved",
      to: [{ kind: "address", email }],
      data: { accountId: r.accountId, label: r.label, link: registrationLinkSpec(r.accountId, requestId, u, r.requestNo, gen, k) },
    });
  send(addresses.account, "a");
  if (!one) send(addresses.personal, "p");
}

export const decideRegistrationDef = defineCallable({ schema: decideSchema }, async (data, req) => {
  const s = await requireStaff(req, { types: ["chair", "admin"], recentAuthSeconds: REAUTH_SECONDS });
  const reason = data.reason?.trim() ?? "";
  if ((data.decision === "reject" || data.decision === "reject_reopen") && !isValidReason(reason)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  return db.runTransaction(async (tx) => {
    const close = await prepareCloseRegistrationTx(tx, data.requestId);
    if (!close) notFound("request_not_found");
    const r = close.r;
    const me = (await recheckStaffInTx(tx, s)) as UserDoc;
    await assertCanDecideTx(tx, s, r);
    const u = close.u;
    const alive = await readAliveTx(tx, r);
    const by = plainActor(s, me);
    const at = Timestamp.now();
    const nowMs = at.toMillis();
    const isNew = isNewRegistration(r);

    if (data.decision === "reject" || data.decision === "reject_reopen") {
      if ((r.status !== "pending" && r.status !== "approved") || !requestAlive(r, u)) precondition("request_not_pending", "이미 처리되었거나 바뀐 신청입니다.");
      rejectRegistrationWrites(tx, data.requestId, close, by, reason, data.decision);
      // [반려하고 다시 받기] (9.14.10 B): the account's daily code / submit limits start over, so the real holder can
      // apply right away after the approver confirmed them by a church contact.
      if (data.decision === "reject_reopen") {
        tx.delete(rateLimitRef(`regCode:acct:${r.accountId}`));
        tx.delete(rateLimitRef(`regSubmit:acct:${r.accountId}`));
      }
      return { status: "rejected" as const };
    }

    if (!requestAlive(r, u)) precondition("request_not_pending", "이미 처리되었거나 바뀐 신청입니다.");

    // ---- reactivation (9.12): one link to a verified notify email the admin picked ----
    if (!isNew) {
      const emails = r.applicant?.emails ?? [];
      const email = data.deliveryEmail ? normalizeEmail(data.deliveryEmail) : r.delivery?.email ?? null;
      if (data.decision === "approve") {
        if (r.status !== "pending") precondition("request_not_pending", "이미 처리되었거나 바뀐 신청입니다.");
        if (!(data.method && data.method.length >= 2)) invalid("method_required", "확인 방법을 골라 주세요.");
      } else if (r.status !== "approved") precondition("request_not_approved", "링크를 다시 보낼 수 없는 신청입니다.");
      if (!email || !emails.includes(email)) invalid("delivery_email_invalid", "신청자가 확인한 주소 중 하나를 골라 주세요.");
      const gen = (r.approvalGen ?? 0) + 1;
      tx.update(requestRef(data.requestId), {
        status: "approved",
        approvalGen: gen,
        ...(data.decision === "approve" ? { decision: { by, method: data.method, reason: null, at } } : {}),
        delivery: { kind: "email", email, emailId: null },
        linkSentAt: at,
        updatedAt: at,
      });
      enqueueMail(tx, {
        type: "registration_approved",
        to: [{ kind: "address", email }],
        data: { accountId: r.accountId, label: r.label, link: registrationLinkSpec(r.accountId, data.requestId, u, r.requestNo, gen, "a") },
      });
      writeAudit(tx, {
        action: data.decision === "approve" ? "registration.approve" : "registration.resend_link",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${r.accountId}`,
        details: { requestId: data.requestId, method: data.method ?? null, holderRound: r.holderRound, approverHolderRound: me.holderRound, approvalGen: gen },
      });
      return { status: "approved" as const };
    }

    // ---- new registration (9.14.4 3), 9.14.10 B) ----
    const block = registrationBlock(alive.mode, u);
    if (block) precondition("registration_blocked", "지금은 이 계정의 등록을 승인할 수 없습니다(로그인 아이디·메일함 인계 확인).", { block });
    if (!alive.slotOk) precondition("reservation_changed", "개인 이메일 예약이 바뀌었습니다. 신청을 반려해 주세요.");
    const personal = r.alias!.email;
    if (r.alias!.sameAsPrimary && personal !== u.loginId) precondition("reservation_changed", "개인 이메일 예약이 바뀌었습니다. 신청을 반려해 주세요.");
    const h = u.mailboxHandover;
    const handover = alive.mode === "enforce" && h ? { kind: h.kind, holderRound: h.holderRound, loginIdVersion: h.loginIdVersion, loginId: h.loginId, confirmedAtMs: h.confirmedAt.toMillis() } : null;

    if (data.decision === "approve") {
      if (r.status !== "pending") precondition("request_not_pending", "이미 처리되었거나 바뀐 신청입니다.");
      if (nowMs >= (r.pendingUntil?.toMillis() ?? r.createdAt.toMillis() + REGISTRATION_PENDING_DAYS * DAY_MS)) precondition("request_expired", "신청 기한(7일)이 지났습니다.");
      const method = data.method as PersonalCheckMethod | undefined;
      if (!method || !(PERSONAL_CHECK_METHODS as readonly string[]).includes(method)) invalid("method_required", "개인 이메일을 확인한 방법을 골라 주세요.");
      const note = data.methodNote?.trim() || null;
      if (method === "other" && !(note && note.length >= 2)) invalid("method_note_required", "확인한 방법을 적어 주세요.");
      if (data.personalEmailChecked !== true) invalid("personal_email_unchecked", "[개인 이메일 확인함]을 체크해 주세요.");
      const gen = (r.approvalGen ?? 0) + 1;
      const approval: RegistrationApproval = {
        gen,
        accountEmail: u.loginId!,
        personalEmail: personal,
        handover,
        accountEmailMethod: handover ? `handover:${handover.kind}` : "dev_open",
        personalEmailMethod: method,
        personalEmailNote: note,
        reservationId: r.alias!.reservationId,
        approvedAt: at,
        completeBy: Timestamp.fromMillis(nowMs + REGISTRATION_COMPLETE_DAYS * DAY_MS),
      };
      tx.update(requestRef(data.requestId), {
        status: "approved",
        approvalGen: gen,
        approval,
        decision: { by, method: note ? `${method}: ${note}` : method, reason: null, at },
        linkSentAt: at,
        updatedAt: at,
      });
      sendRegistrationLinks(tx, data.requestId, r, u, gen, { account: approval.accountEmail, personal });
      writeAudit(tx, {
        action: "registration.approve",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${r.accountId}`,
        details: {
          requestId: data.requestId,
          holderRound: r.holderRound,
          approverHolderRound: me.holderRound,
          approvalGen: gen,
          accountEmailMethod: approval.accountEmailMethod,
          personalEmailMethod: method,
          personalEmailNote: note,
        },
      });
      return { status: "approved" as const };
    }

    // resend: new generation, same frozen addresses, the deadline from approval stays (9.14.10 B).
    const ap = r.approval;
    if (r.status !== "approved" || !ap) precondition("request_not_approved", "링크를 다시 보낼 수 없는 신청입니다.");
    if (nowMs >= ap.completeBy.toMillis()) precondition("request_expired", "등록 완료 기한(승인 뒤 7일)이 지났습니다. 신청을 반려하고 다시 받아 주세요.");
    if (u.loginId !== ap.accountEmail || !sameHandover(ap, u)) precondition("reservation_changed", "계정 이메일이나 인계 확인이 바뀌었습니다. 신청을 반려해 주세요.");
    const gen = (r.approvalGen ?? 0) + 1;
    tx.update(requestRef(data.requestId), { approvalGen: gen, "approval.gen": gen, linkSentAt: at, updatedAt: at });
    sendRegistrationLinks(tx, data.requestId, r, u, gen, { account: ap.accountEmail, personal: ap.personalEmail });
    writeAudit(tx, {
      action: "registration.resend_link",
      actor: { accountId: s.accountId, authUid: s.uid },
      target: `users/${r.accountId}`,
      details: { requestId: data.requestId, approvalGen: gen },
    });
    return { status: "approved" as const };
  });
});

/** The handover frozen at approval is still the account's valid one (enforce mode). */
function sameHandover(ap: RegistrationApproval, u: UserDoc): boolean {
  if (!ap.handover) return true;
  const h = u.mailboxHandover;
  return !!h && handoverValid(u) && h.kind === ap.handover.kind && h.confirmedAt.toMillis() === ap.handover.confirmedAtMs && h.loginIdVersion === ap.handover.loginIdVersion;
}

// ---------- completion hooks (credentialOps.ts, 9.14.4 4), 9.14.10 B) ----------

/**
 * Pure checks of a registration-complete link against the request and account (start and switch of the credential
 * op). `ref.linkNo` carries the link's approval generation. Throws link_invalid.
 */
export function assertRegistrationLink(u: UserDoc, r: RegistrationRequestDoc | null, ref: { requestNo?: number; linkNo?: number }): void {
  const d = r as RegDoc | null;
  if (!d || d.kind !== "registration" || d.status !== "approved" || d.requestNo !== ref.requestNo || d.accountId !== u.accountId) precondition("link_invalid");
  const gen = ref.linkNo ?? 0;
  if (gen < 1 || (d.approvalGen ?? 0) !== gen) precondition("link_invalid");
  if (!isNewRegistration(d)) return;
  const ap = d.approval;
  if (!ap || ap.gen !== gen || Date.now() >= ap.completeBy.toMillis()) precondition("link_invalid");
  if ((u.loginIdVersion ?? 0) !== (d.loginIdVersion ?? 0) || u.loginId !== ap.accountEmail || !sameHandover(ap, u)) precondition("link_invalid");
  if (ap.reservationId && u.pendingLoginAlias?.reservationId !== ap.reservationId) precondition("link_invalid");
}

export interface RegistrationCompletionReads {
  mode: Awaited<ReturnType<typeof readPolicyTx>>;
  activate: ActivateAliasResult | null;
}

/** READS for the switch transaction of a new registration (policy and the exact pending alias). null otherwise. */
export async function readRegistrationCompletionTx(tx: Transaction, u: UserDoc | null, r: RegistrationRequestDoc | null): Promise<RegistrationCompletionReads | null> {
  const d = r as RegDoc | null;
  if (!u || !d || !isNewRegistration(d)) return null;
  const mode = await readPolicyTx(tx);
  const rid = d.approval?.reservationId ?? null;
  const activate = rid ? await prepareActivateAliasTx(tx, { accountId: u.accountId, reservationId: rid, requestId: registrationRequestId(d.accountId, d.requestNo) }) : null;
  return { mode, activate };
}

/** Checks on those reads (after assertState). */
export function assertRegistrationCompletion(u: UserDoc, x: RegistrationCompletionReads | null): void {
  if (!x) return;
  if (registrationBlock(x.mode, u)) precondition("link_invalid");
  if (x.activate && !x.activate.ok) precondition("link_invalid");
}

/**
 * WRITES of a new registration's completion, in the switch transaction: holder data from the request, the pending
 * alias (exactly that reservation) becomes the login alias, and "등록이 끝났습니다" to both addresses. The notify email,
 * holder round record, counters and redirect release stay in credentialOps.commitActivation.
 */
export function applyRegistrationCompletion(tx: Transaction, u: UserDoc, r: RegistrationRequestDoc | null, x: RegistrationCompletionReads | null): void {
  const d = r as RegDoc | null;
  if (!x || !d || !isNewRegistration(d)) return;
  tx.update(userRef(u.accountId), {
    holderName: d.applicant?.name ?? null,
    holderPhone: d.applicant?.phone ?? null,
    holderMemberNo: d.applicant?.memberNo ?? null,
    currentRegistrationRequestId: null,
  });
  if (x.activate?.ok) x.activate.apply();
  const ap = d.approval!;
  for (const email of [...new Set([ap.accountEmail, ap.personalEmail])]) {
    enqueueMail(tx, { type: "registration_done", to: [{ kind: "address", email }], data: { accountId: u.accountId, label: u.label } });
  }
}

/** Send-time check of registration_approved (9.14.10 B 대기 중인 메일은 발송 직전에 다시 확인). null = send. */
export async function registrationLinkCancelReason(d: Record<string, any>): Promise<string | null> {
  const p = (d.link?.payload ?? {}) as { q?: string; g?: number; n?: number };
  if (!p.q) return "registration_closed";
  const r = (await requestRef(p.q).get()).data() as RegDoc | undefined;
  if (!r || r.status !== "approved" || r.requestNo !== p.n) return "registration_closed";
  if ((r.approvalGen ?? 0) !== (p.g ?? 0)) return "approval_superseded";
  if (r.approval && r.approval.completeBy.toMillis() <= Date.now()) return "registration_closed";
  const u = (await userRef(r.accountId).get()).data() as UserDoc | undefined;
  if (!u || !requestAlive(r, u)) return "registration_closed";
  return null;
}

// ---------- listRegistrationRequests ----------

export const listRegistrationRequestsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { types: ["chair", "admin"] });
  // Only open requests are read (the daily job moves dead approved resets to `expired`), so the window holds the
  // whole inbox; both filters are equality/in only and are served by single-field indexes.
  const open = db.collection("registrationRequests").where("status", "in", ["pending", "approved"]);
  const q = s.accountType === "chair" ? open.where("approverAccountId", "==", s.accountId) : open;
  const snap = await q.limit(500).get();
  const docs = snap.docs
    .map((d) => ({ id: d.id, r: d.data() as RegDoc }))
    .filter((x) => x.r.status === "pending" || x.r.status === "approved")
    // A chair only sees requests routed to the chair (not those that went to admins while the chair was inactive).
    .filter((x) => s.accountType !== "chair" || x.r.approverType === "chair");
  const chairIds = [...new Set(docs.map((x) => x.r.approverAccountId).filter((x): x is string => !!x))];
  const accIds = [...new Set(docs.map((x) => x.r.accountId))];
  const [chairs, accounts, mode] = await Promise.all([
    chairIds.length ? db.getAll(...chairIds.map((id) => userRef(id))) : Promise.resolve([]),
    accIds.length ? db.getAll(...accIds.map((id) => userRef(id))) : Promise.resolve([]),
    readPolicy(),
  ]);
  const chairActive = new Map(chairs.map((c) => [c.id, c.get("status") === "active"]));
  const accountOf = new Map(accounts.map((a) => [a.id, a.data() as UserDoc | undefined]));
  const out = [];
  for (const { id, r } of docs) {
    const canDecide = canDecideSync(s, r, chairActive.get(r.approverAccountId ?? "") ?? false);
    let accountEmails: { emailId: string; email: string }[] = [];
    if (r.kind === "password_reset" && r.status === "pending" && canDecide) {
      const es = await db.collection(`users/${r.accountId}/notifyEmails`).where("status", "==", "verified").get();
      accountEmails = es.docs.map((e) => ({ emailId: e.id, email: String(e.get("email")) }));
    }
    const u = accountOf.get(r.accountId);
    const isNew = isNewRegistration(r);
    out.push({
      requestId: id,
      kind: r.kind,
      source: r.source,
      isNew,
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
      // 9.14.10 B two-address view
      accountEmail: isNew ? (r.approval?.accountEmail ?? u?.loginId ?? null) : null,
      personalEmail: isNew ? r.alias!.email : null,
      accountEmailCheck: isNew && u ? accountEmailCheck(mode, u) : null,
      approvalGen: r.approvalGen ?? 0,
      pendingUntil: r.pendingUntil?.toMillis() ?? null,
      approvedAt: r.approval?.approvedAt?.toMillis() ?? null,
      completeBy: r.approval?.completeBy?.toMillis() ?? null,
      personalEmailMethod: r.approval?.personalEmailMethod ?? null,
    });
  }
  out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return { requests: out };
});

/** Account email check for the approval screen: dev_open needs none; enforce needs a valid mailbox handover. */
function accountEmailCheck(mode: Awaited<ReturnType<typeof readPolicy>>, u: UserDoc): { ok: boolean; how: string } {
  if (mode === "dev_open") return { ok: true, how: "dev_open" };
  if (!mode) return { ok: false, how: "registration_stopped" };
  const block = registrationBlock(mode, u);
  if (block) return { ok: false, how: block };
  return { ok: true, how: `handover:${u.mailboxHandover!.kind}` };
}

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
 * Deadline of an open registration request (9.14.10 B): pending -> 7 days from submission; approved (new
 * registrations) -> completeBy (7 days from approval, not extended); reactivation -> 7 days from the request.
 */
export function registrationDeadline(r: RegDoc): number {
  if (r.status === "approved" && r.approval?.completeBy) return r.approval.completeBy.toMillis();
  if (r.status === "pending" && r.pendingUntil) return r.pendingUntil.toMillis();
  return r.createdAt.toMillis() + REGISTRATION_PENDING_DAYS * DAY_MS;
}

/**
 * 9.14.10 B: registrations past their deadline are void; the account goes back and the pending personal email
 * reservation is released (exact reservationId). 9.7: an approved password reset whose link (or recovery code) can
 * no longer be used becomes `expired`. 9.14.9: release requests close after 14 days (releaseRequests.ts).
 */
export async function expireStaleRegistrations(nowMs = Date.now()): Promise<number> {
  const snap = await db.collection("registrationRequests").where("status", "in", ["pending", "approved"]).get();
  let n = 0;
  for (const d of snap.docs) {
    const r = d.data() as RegDoc;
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
    if (r.kind !== "registration" || registrationDeadline(r) > nowMs) continue;
    const done = await db.runTransaction(async (tx) => {
      const x = await prepareCloseRegistrationTx(tx, d.id);
      if (!x || (x.r.status !== "pending" && x.r.status !== "approved") || registrationDeadline(x.r) > nowMs) return false;
      closeRegistrationWrites(tx, d.id, x, "expired");
      writeAudit(tx, { action: "registration.expire", actor: "system", target: `users/${x.r.accountId}`, details: { requestId: d.id, from: x.r.status } });
      return true;
    });
    if (done) n++;
  }
  n += await expireReleaseRequests(nowMs);
  return n;
}

/** Writes for voiding an open request in someone else's transaction (login id change, reset): see closeRegistrationWrites. */
export function supersedeRegistrationWrites(tx: Transaction, requestId: string, x: CloseReads, cause: string) {
  closeRegistrationWrites(tx, requestId, x, "superseded", { cancelCause: cause });
}
