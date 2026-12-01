// 9.13 사용 중인 계정의 새 로그인 메일 확인: startLoginEmailCheck -> code to the CURRENT login id address
// (security mail login_email_recheck_code) -> verifyLoginEmailCheck adds the "login mail" notify entry in the same
// transaction (5-address limit, duplicate address only gets the marker). Recent re-auth (5 min); admins need TOTP
// (requireStaff); only the account's current login link; an admin cannot do it for someone else.
import { z } from "zod";
import type { Timestamp } from "firebase-admin/firestore";
import { LIMITS } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp as Ts } from "../lib/firebase";
import { invalid, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { recheckStaffInTx, requireStaff } from "../lib/session";
import { hmacHex, randomDigits } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { reexpandNoRecipientEvents } from "../mail/contract";
import { notifyEmailsCol, userRef, type UserDoc } from "./model";
import { loginEmailCheckRef } from "./loginIds";
import { REAUTH_SECONDS } from "./registration";

export const LOGIN_EMAIL_CHECK_MINUTES = LIMITS.emailCodeMinutes;

/** loginEmailChecks/{id} (5.9). */
export interface LoginEmailCheckDoc {
  accountId: string;
  authUid: string;
  holderRound: number;
  loginIdVersion: number;
  email: string;
  codeHash: string;
  expiresAt: Timestamp;
  attempts: number;
  status: "pending" | "used" | "void";
  createdAt?: unknown;
}

export const loginCheckCodeHash = (checkId: string, code: string) => hmacHex("login-email-check", checkId, code);

export const startLoginEmailCheckDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req, { recentAuthSeconds: REAUTH_SECONDS });
  await hitLimits([
    { key: `loginEmailCheck:acct:${s.accountId}`, max: 5, windowSeconds: 3600 },
    { key: `loginEmailCheck:all`, max: 500, windowSeconds: 86400 },
  ]);
  const checkId = db.collection("loginEmailChecks").doc().id;
  const code = randomDigits(6);
  return db.runTransaction(async (tx) => {
    const u = (await recheckStaffInTx(tx, s)) as UserDoc;
    const all = await tx.get(notifyEmailsCol(s.accountId));
    if (!u.loginId) precondition("no_login_id", "로그인 아이디가 없습니다. 관리자에게 문의해 주세요.");
    const same = all.docs.find((d) => d.get("email") === u.loginId);
    if (same && same.get("loginMail") === true && same.get("status") === "verified") {
      precondition("login_mail_already_verified", "로그인 메일은 이미 확인되었습니다.");
    }
    // A new entry needs a free slot; an existing entry for the same address only gets the marker.
    if (!same && all.size >= LIMITS.maxNotifyEmails) precondition("email_limit", "알림 이메일이 5개입니다. 하나를 지운 뒤 다시 해 주세요.");
    if (u.currentLoginEmailCheckId) tx.set(loginEmailCheckRef(u.currentLoginEmailCheckId), { status: "void", voidedAt: FieldValue.serverTimestamp() }, { merge: true });
    const doc: LoginEmailCheckDoc = {
      accountId: u.accountId,
      authUid: s.uid,
      holderRound: u.holderRound,
      loginIdVersion: u.loginIdVersion ?? 0,
      email: u.loginId,
      codeHash: loginCheckCodeHash(checkId, code),
      expiresAt: Ts.fromMillis(Date.now() + LOGIN_EMAIL_CHECK_MINUTES * 60_000),
      attempts: 0,
      status: "pending",
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.create(loginEmailCheckRef(checkId), doc);
    tx.update(userRef(u.accountId), { currentLoginEmailCheckId: checkId });
    enqueueMail(tx, {
      type: "login_email_recheck_code",
      to: [{ kind: "address", email: u.loginId }],
      data: { code, minutes: LOGIN_EMAIL_CHECK_MINUTES, checkId, accountId: u.accountId },
    });
    return { checkId, email: u.loginId, minutes: LOGIN_EMAIL_CHECK_MINUTES };
  });
});

type VerifyOutcome = "ok" | "check_invalid" | "code_invalid" | "code_expired" | "code_locked" | "email_limit";

export const verifyLoginEmailCheckDef = defineCallable(
  { schema: z.object({ checkId: z.string().min(1).max(64), code: z.string().max(12) }) },
  async (data, req) => {
    const s = await requireStaff(req, { recentAuthSeconds: REAUTH_SECONDS });
    const ref = loginEmailCheckRef(data.checkId);
    const outcome: VerifyOutcome = await db.runTransaction(async (tx) => {
      const u = (await recheckStaffInTx(tx, s)) as UserDoc;
      const c = (await tx.get(ref)).data() as LoginEmailCheckDoc | undefined;
      const all = await tx.get(notifyEmailsCol(s.accountId));
      if (!c || c.accountId !== u.accountId || u.currentLoginEmailCheckId !== data.checkId || c.status !== "pending") return "check_invalid";
      // Same login link, holder round and login id version as when the code was sent.
      if (c.authUid !== s.uid || c.holderRound !== u.holderRound || c.loginIdVersion !== (u.loginIdVersion ?? 0) || c.email !== u.loginId) {
        return "check_invalid";
      }
      if ((c.attempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return "code_locked";
      if (c.expiresAt.toMillis() <= Date.now()) return "code_expired";
      if (loginCheckCodeHash(data.checkId, data.code.trim()) !== c.codeHash) {
        tx.update(ref, { attempts: FieldValue.increment(1) });
        return "code_invalid";
      }
      const same = all.docs.find((d) => d.get("email") === c.email);
      if (!same && all.size >= LIMITS.maxNotifyEmails) return "email_limit";
      const at = FieldValue.serverTimestamp();
      tx.update(ref, { status: "used", usedAt: at });
      tx.update(userRef(u.accountId), { currentLoginEmailCheckId: null, loginMailRemovedVersion: null });
      if (same) {
        // Already a personal entry: no new entry, only the "login mail" mark (and verified by this code).
        tx.update(same.ref, {
          loginMail: true,
          alsoPersonal: true,
          status: "verified",
          verifyCodeHash: null,
          verifyExpiresAt: null,
          ...(same.get("status") === "verified" ? {} : { verifiedAt: at }),
        });
      } else {
        tx.create(notifyEmailsCol(u.accountId).doc(), {
          email: c.email,
          status: "verified",
          verifyCodeHash: null,
          verifyExpiresAt: null,
          verifyAttempts: 0,
          loginMail: true,
          addedAt: at,
          verifiedAt: at,
        });
      }
      writeAudit(tx, {
        action: "login_mail.verify",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${u.accountId}`,
        details: { email: c.email, loginIdVersion: c.loginIdVersion, holderRound: c.holderRound, existingEntry: !!same },
      });
      return "ok";
    });
    if (outcome === "email_limit") precondition("email_limit", "알림 이메일이 5개입니다. 하나를 지운 뒤 다시 해 주세요.");
    if (outcome === "check_invalid") precondition("check_invalid", "확인 요청이 바뀌었거나 끝났습니다. 코드를 다시 받아 주세요.");
    if (outcome !== "ok") invalid(outcome, "확인 코드가 맞지 않습니다.");
    try {
      await reexpandNoRecipientEvents(s.accountId);
    } catch {
      /* best effort; the mail worker also retries */
    }
    return { verified: true };
  },
);
