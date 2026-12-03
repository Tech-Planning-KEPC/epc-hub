// Finishing an admin-set password (design 9.14.2 "관리자가 정한 비밀번호는 처음 로그인 때 바꾼다", 9.14.10 A).
//
// A `mustChange` login (authAccounts.origin "admin_set") may only finish the password change. In production that
// change needs ONE holder proof:
//   1. a 6-digit code sent to the account's registered login personal email (users.loginAlias, valid reservation;
//      15 minutes, 5 tries, a resend voids the previous code). An address typed on this screen is never used.
//   2. the 8-digit transfer code the admin handed over with the password (adminSetPasswords shows it once; only an
//      HMAC is stored on the login, 5 tries, it dies with the login).
// An account without a login personal email can only use 2. With PASSWORD_FORCE_CHANGE=off in a listed dev project
// none of this applies (the login is not mustChange at all).
//
// The code/attempt state lives on the mustChange login's authAccounts doc, so retiring that login (change finished,
// reset, quarantine, expiry) voids every pending code at once.
import { z } from "zod";
import type { Timestamp as Ts } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, Timestamp } from "../lib/firebase";
import { denied, fail, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { hmacHex, randomDigits } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { passwordForceChangeOff } from "../lib/env";
import { requireStaff } from "../lib/session";
import type { AuthAccount } from "../shared/types";
import { authAccountRef, userRef, type UserDoc } from "./model";
import { validLoginAlias } from "./addressReservations";

export const MUST_CHANGE_CODE_MINUTES = 15;
export const MUST_CHANGE_MAX_TRIES = 5;
/** 9.14.2: an admin-set password can be used for 7 days. */
export const ADMIN_SET_VALID_DAYS = 7;

/** Fields this module keeps on a mustChange login's authAccounts doc (besides AuthAccount.transferCodeHash). */
export interface MustChangeLoginFields {
  /** Current email code (only its HMAC), bound to the alias reservation it was sent to. */
  mustChangeCode?: { hash: string; expiresAt: Ts; attempts: number; reservationId: string; email: string } | null;
  transferCodeAttempts?: number;
  /** HMAC (server key, keyed by the op) of the admin-set value, to refuse it as the new password. Never the value. */
  adminSetMac?: string | null;
}
type LoginDoc = AuthAccount & MustChangeLoginFields;

export type MustChangeProof = { kind: "email_code"; code: string } | { kind: "transfer_code"; code: string };

export const proofSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email_code"), code: z.string().min(1).max(20) }),
  z.object({ kind: z.literal("transfer_code"), code: z.string().min(1).max(20) }),
]);

const normCode = (c: string) => c.replace(/[\s-]/g, "");

/** HMAC of a transfer code, keyed by the credential op that made the login (authAccounts.opId). */
export const transferCodeHashOf = (opId: string, code: string) => hmacHex("transfer-code", opId, normCode(code));
/** HMAC of the admin-set password value, keyed by the op (same op id as the login's authAccounts.opId). */
export const adminSetMacOf = (opId: string, password: string) => hmacHex("admin-set-pw", opId, password);
const emailCodeHashOf = (uid: string, reservationId: string, code: string) => hmacHex("must-change-code", uid, reservationId, normCode(code));

/** "ab***@example.com": enough for the holder to recognise the address, not enough to learn it. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
}

/**
 * Verify a holder proof for a mustChange login (9.14.10 A). Wrong codes count a try (committed even though the call
 * fails). Throws with code_invalid / code_expired / code_locked / transfer_code_unavailable / proof_required.
 * Also refuses the admin-set value itself as the new password.
 */
export async function checkMustChangeProof(uid: string, accountId: string, proof: MustChangeProof | undefined, newPassword: string): Promise<void> {
  if (!proof) precondition("proof_required", "개인 이메일로 받은 코드나 관리자에게 받은 전달 코드를 넣어 주세요.");
  const u = (await userRef(accountId).get()).data() as UserDoc | undefined;
  const alias = u && proof.kind === "email_code" ? await validLoginAlias(u) : null;
  const res = await db.runTransaction(async (tx) => {
    const a = (await tx.get(authAccountRef(uid))).data() as LoginDoc | undefined;
    if (!a || a.status !== "active" || a.accountId !== accountId) return { fail: "login_not_active" as const };
    if (a.adminSetMac && a.opId && a.adminSetMac === adminSetMacOf(a.opId, newPassword)) return { fail: "password_same_as_admin_set" as const };
    if (proof.kind === "transfer_code") {
      if (!a.transferCodeHash || !a.opId) return { fail: "transfer_code_unavailable" as const };
      const tries = a.transferCodeAttempts ?? 0;
      if (tries >= MUST_CHANGE_MAX_TRIES) return { fail: "code_locked" as const };
      if (transferCodeHashOf(a.opId, proof.code) !== a.transferCodeHash) {
        tx.update(authAccountRef(uid), { transferCodeAttempts: tries + 1 });
        return { fail: "code_invalid" as const };
      }
      return { fail: null };
    }
    const c = a.mustChangeCode;
    if (!c) return { fail: "code_expired" as const };
    if (c.expiresAt.toMillis() <= Date.now()) return { fail: "code_expired" as const };
    if (c.attempts >= MUST_CHANGE_MAX_TRIES) return { fail: "code_locked" as const };
    // The code is only good while the address it went to is still the account's valid login personal email.
    if (!alias || alias.reservationId !== c.reservationId || alias.email !== c.email) return { fail: "code_expired" as const };
    if (emailCodeHashOf(uid, c.reservationId, proof.code) !== c.hash) {
      tx.update(authAccountRef(uid), { "mustChangeCode.attempts": c.attempts + 1 });
      return { fail: "code_invalid" as const };
    }
    return { fail: null };
  });
  const f = res.fail;
  if (f === null) return;
  if (f === "login_not_active") denied("login_not_active");
  if (f === "password_same_as_admin_set") fail("invalid-argument", f, "관리자가 정한 비밀번호와 다른 비밀번호를 정해 주세요.");
  if (f === "transfer_code_unavailable") precondition(f, "전달 코드가 없습니다. 개인 이메일 코드를 쓰거나 관리자에게 다시 요청해 주세요.");
  if (f === "code_locked" || f === "code_expired") precondition(f);
  fail("invalid-argument", "code_invalid");
}

/** 비밀번호를 꼭 바꿔야 할 때의 화면 정보 (9.14.10 A). Allowed for mustChange logins. */
export const getMustChangeInfoDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { allowMustChange: true });
  const [aSnap, uSnap] = await Promise.all([authAccountRef(s.uid).get(), userRef(s.accountId).get()]);
  const a = aSnap.data() as LoginDoc | undefined;
  const u = uSnap.data() as UserDoc | undefined;
  const alias = u ? await validLoginAlias(u) : null;
  const forceOff = passwordForceChangeOff();
  return {
    accountId: s.accountId,
    label: u?.label ?? s.accountId,
    mustChange: s.mustChange,
    /** The login's password was set by an admin (dev: shown with [나중에] although not forced). */
    adminSet: a?.origin === "admin_set",
    forceOff,
    mustChangeUntil: a?.mustChangeUntil?.toMillis?.() ?? null,
    aliasMasked: alias ? maskEmail(alias.email) : null,
    transferCodeUsable: !!a?.transferCodeHash && (a.transferCodeAttempts ?? 0) < MUST_CHANGE_MAX_TRIES,
  };
});

/** Send the 6-digit code to the registered login personal email (never to an address typed here). */
export const sendMustChangeCodeDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { allowMustChange: true });
  if (!s.mustChange) precondition("not_must_change", "지금은 비밀번호를 꼭 바꾸지 않아도 됩니다.");
  const u = (await userRef(s.accountId).get()).data() as UserDoc | undefined;
  const alias = u ? await validLoginAlias(u) : null;
  if (!alias) precondition("no_login_alias", "등록된 개인 이메일이 없습니다. 관리자에게 받은 전달 코드를 넣어 주세요.");
  await hitLimits([{ key: `mustChangeCode:acct:${s.accountId}`, max: 5, windowSeconds: 3600 }]);
  const code = randomDigits(6);
  await db.runTransaction(async (tx) => {
    const a = (await tx.get(authAccountRef(s.uid))).data() as LoginDoc | undefined;
    if (!a || a.status !== "active" || a.accountId !== s.accountId) denied("login_not_active");
    tx.update(authAccountRef(s.uid), {
      mustChangeCode: {
        hash: emailCodeHashOf(s.uid, alias.reservationId, code),
        expiresAt: Timestamp.fromMillis(Date.now() + MUST_CHANGE_CODE_MINUTES * 60_000),
        attempts: 0,
        reservationId: alias.reservationId,
        email: alias.email,
      },
    });
    enqueueMail(tx, {
      type: "must_change_code",
      to: [{ kind: "address", email: alias.email }],
      data: { code, minutes: MUST_CHANGE_CODE_MINUTES, accountId: s.accountId },
    });
  });
  return { sentTo: maskEmail(alias.email), minutes: MUST_CHANGE_CODE_MINUTES };
});
