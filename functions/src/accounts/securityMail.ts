// Send-time validity of the accounts security code mails (7.1 보안용 확인 메일, 9.2, 9.13). Called by the mail
// module right before sending (mail/recheck.ts cancelReason). Only reads; returns null (send) or a cancel reason.
// The recipient is fixed to the address recorded in the request; nothing else (no ops fallback).
import { db } from "../lib/firebase";
import type { UserDoc } from "./model";
import { initialChallengeRef, loginEmailCheckRef, loginIdRef, readPolicy, registrationBlock } from "./loginIds";

export const SECURITY_CODE_TYPES = ["initial_login_code", "login_email_recheck_code"] as const;

export async function securityCodeCancelReason(type: string, data: Record<string, any>, address: string): Promise<string | null> {
  if (!data.code) return "code_scrubbed";
  const nowMs = Date.now();
  if (type === "initial_login_code") {
    const id = typeof data.challengeId === "string" ? data.challengeId : "";
    if (!id) return "request_missing";
    const c = (await initialChallengeRef(id).get()).data();
    if (!c) return "request_missing";
    const u = (await db.doc(`users/${c.accountId}`).get()).data() as UserDoc | undefined;
    if (!u || u.currentInitialChallengeId !== id || c.status !== "pending") return "request_void";
    if ((c.expiresAt?.toMillis?.() ?? 0) <= nowMs) return "request_expired";
    if (c.loginIdVersion !== (u.loginIdVersion ?? 0) || c.holderRound !== u.holderRound || c.loginId !== u.loginId) return "request_void";
    if (address !== c.loginId) return "address_changed";
    const res = (await loginIdRef(c.loginId).get()).data();
    if (!res || res.accountId !== u.accountId) return "request_void";
    // 운영 차단 (stage 2 of 4): same policy right before sending.
    if (registrationBlock(await readPolicy(), u)) return "registration_blocked";
    return null;
  }
  if (type === "login_email_recheck_code") {
    const id = typeof data.checkId === "string" ? data.checkId : "";
    if (!id) return "request_missing";
    const c = (await loginEmailCheckRef(id).get()).data();
    if (!c) return "request_missing";
    const u = (await db.doc(`users/${c.accountId}`).get()).data() as UserDoc | undefined;
    if (!u || u.currentLoginEmailCheckId !== id || c.status !== "pending") return "request_void";
    if ((c.expiresAt?.toMillis?.() ?? 0) <= nowMs) return "request_expired";
    if (c.loginIdVersion !== (u.loginIdVersion ?? 0) || c.holderRound !== u.holderRound || c.email !== u.loginId) return "request_void";
    if (u.status !== "active" || u.authUid !== c.authUid) return "request_void";
    if (address !== c.email) return "address_changed";
    return null;
  }
  return null;
}
