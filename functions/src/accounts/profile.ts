// 9.6 내 정보, 9.8 알림 이메일 (본인·관리자). Adding/removing a notify email needs a recent re-auth (5 min).
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { recheckStaffInTx, requireStaff } from "../lib/session";
import { hmacHex, randomDigits } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { isValidReason } from "../shared/claimRules";
import { reexpandNoRecipientEvents } from "../mail/contract";
import { accountRecipient, getUserTx, holderRef, normalizeEmail, notifyEmailsCol, requireAccountId, userRef, type RegistrationRequestDoc, type UserDoc } from "./model";
import { REAUTH_SECONDS } from "./registration";

const codeHash = (accountId: string, emailId: string, code: string) => hmacHex("notify-email-code", accountId, emailId, code);

// ---------- profile ----------

export const updateMyProfileDef = defineCallable(
  { schema: z.object({ holderName: z.string().trim().min(1).max(40), holderPhone: z.string().trim().max(30).optional() }) },
  async (data, req) => {
    const s = await requireStaff(req);
    await db.runTransaction(async (tx) => {
      const u = await recheckStaffInTx(tx, s);
      const h = await tx.get(holderRef(s.accountId, u.holderRound));
      const nameChanged = u.holderName !== data.holderName;
      const phone = data.holderPhone ?? u.holderPhone ?? null;
      const phoneChanged = phone !== (u.holderPhone ?? null);
      if (!nameChanged && !phoneChanged) return;
      tx.update(userRef(s.accountId), { holderName: data.holderName, holderPhone: phone });
      // 2.3: name changes are kept with the holder round.
      const history = Array.isArray(h.get("nameHistory")) ? (h.get("nameHistory") as unknown[]) : [];
      tx.set(
        holderRef(s.accountId, u.holderRound),
        {
          round: u.holderRound,
          holderName: data.holderName,
          holderPhone: phone,
          ...(nameChanged ? { nameHistory: [...history, { from: u.holderName, to: data.holderName, at: Timestamp.now(), byAuthUid: s.uid }] } : {}),
        },
        { merge: true },
      );
      writeAudit(tx, {
        action: "profile.update",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `users/${s.accountId}`,
        details: { holderRound: u.holderRound, ...(nameChanged ? { nameFrom: u.holderName, nameTo: data.holderName } : {}), phoneChanged },
      });
    });
    return { saved: true };
  },
);

// ---------- self notify emails ----------

export async function listEmails(accountId: string) {
  const snap = await notifyEmailsCol(accountId).get();
  return snap.docs
    .map((d) => ({
      emailId: d.id,
      email: String(d.get("email")),
      status: d.get("status") as "pending" | "verified",
      addedAt: (d.get("addedAt") as Timestamp | undefined)?.toMillis() ?? null,
      verifiedAt: (d.get("verifiedAt") as Timestamp | undefined)?.toMillis() ?? null,
      /** "로그인 메일" entry (2.2 Q43, 9.13). */
      loginMail: d.get("loginMail") === true,
    }))
    .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0));
}

export const listMyNotifyEmailsDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req);
  return { emails: await listEmails(s.accountId) };
});

/** Add an address (or resend the code for one still pending): format, duplicate and 5-address limit (9.8). */
export const addNotifyEmailDef = defineCallable({ schema: z.object({ email: z.string().max(254) }) }, async (data, req) => {
  const s = await requireStaff(req, { recentAuthSeconds: REAUTH_SECONDS });
  const email = normalizeEmail(data.email);
  if (!email) invalid("invalid_email", "이메일 형식이 올바르지 않습니다.");
  await hitLimits([
    { key: `notifyCode:addr:${email}`, max: 5, windowSeconds: 3600 },
    { key: `notifyCode:acct:${s.accountId}`, max: 10, windowSeconds: 3600 },
    { key: `notifyCode:all`, max: 500, windowSeconds: 86400 },
  ]);
  const code = randomDigits(6);
  return db.runTransaction(async (tx) => {
    const u = await recheckStaffInTx(tx, s);
    const all = await tx.get(notifyEmailsCol(s.accountId));
    const same = all.docs.find((d) => d.get("email") === email);
    if (same?.get("status") === "verified") precondition("email_exists", "이미 등록된 주소입니다.");
    if (!same && all.size >= LIMITS.maxNotifyEmails) precondition("email_limit", "알림 이메일은 5개까지 등록할 수 있습니다.");
    const ref = same?.ref ?? notifyEmailsCol(s.accountId).doc();
    tx.set(
      ref,
      {
        email,
        status: "pending",
        verifyCodeHash: codeHash(s.accountId, ref.id, code),
        verifyExpiresAt: Timestamp.fromMillis(Date.now() + LIMITS.emailCodeMinutes * 60_000),
        verifyAttempts: 0,
        ...(same ? {} : { addedAt: FieldValue.serverTimestamp(), verifiedAt: null }),
      },
      { merge: true },
    );
    enqueueMail(tx, { type: "notify_email_code", to: [{ kind: "address", email }], data: { code, minutes: LIMITS.emailCodeMinutes, accountId: s.accountId } });
    if (!same) {
      writeAudit(tx, { action: "notify_email.add", actor: { accountId: s.accountId, authUid: s.uid }, target: `users/${s.accountId}`, details: { email, holderRound: u.holderRound } });
    }
    return { emailId: ref.id, minutes: LIMITS.emailCodeMinutes };
  });
});

export const verifyNotifyEmailDef = defineCallable(
  { schema: z.object({ emailId: z.string().min(1).max(64), code: z.string().max(12) }) },
  async (data, req) => {
    const s = await requireStaff(req);
    const outcome = await db.runTransaction(async (tx) => {
      await recheckStaffInTx(tx, s);
      const ref = notifyEmailsCol(s.accountId).doc(data.emailId);
      const d = (await tx.get(ref)).data();
      if (!d) return "not_found" as const;
      if (d.status === "verified") return "ok" as const;
      if ((d.verifyAttempts ?? 0) >= LIMITS.emailCodeMaxAttempts) return "code_locked" as const;
      if (!d.verifyExpiresAt || (d.verifyExpiresAt as Timestamp).toMillis() <= Date.now()) return "code_expired" as const;
      if (codeHash(s.accountId, data.emailId, data.code.trim()) !== d.verifyCodeHash) {
        tx.update(ref, { verifyAttempts: FieldValue.increment(1) });
        return "code_invalid" as const;
      }
      tx.update(ref, { status: "verified", verifyCodeHash: null, verifyExpiresAt: null, verifiedAt: FieldValue.serverTimestamp() });
      writeAudit(tx, { action: "notify_email.verify", actor: { accountId: s.accountId, authUid: s.uid }, target: `users/${s.accountId}`, details: { email: d.email } });
      return "ok" as const;
    });
    if (outcome === "not_found") notFound("email_not_found");
    if (outcome !== "ok") invalid(outcome, "확인 코드가 맞지 않습니다.");
    // 7.2: events that found no address for this account may now be sent.
    try {
      await reexpandNoRecipientEvents(s.accountId);
    } catch {
      /* best effort; the mail worker also retries */
    }
    return { verified: true };
  },
);

export const removeNotifyEmailDef = defineCallable({ schema: z.object({ emailId: z.string().min(1).max(64) }) }, async (data, req) => {
  const s = await requireStaff(req, { recentAuthSeconds: REAUTH_SECONDS });
  return db.runTransaction(async (tx) => {
    const u = await recheckStaffInTx(tx, s);
    return removeEmailTx(tx, u as UserDoc, data.emailId, { accountId: s.accountId, authUid: s.uid }, "self", null);
  });
});

async function removeEmailTx(
  tx: FirebaseFirestore.Transaction,
  u: UserDoc,
  emailId: string,
  actor: { accountId: string; authUid: string },
  by: "self" | "admin",
  reason: string | null,
) {
  const accountId = u.accountId;
  const ref = notifyEmailsCol(accountId).doc(emailId);
  const d = (await tx.get(ref)).data();
  if (!d) notFound("email_not_found");
  const rest = await tx.get(notifyEmailsCol(accountId).where("status", "==", "verified"));
  // 9.8 삭제: reset links already issued to this address become invalid. Superseding the request voids the link at
  // the switch (assertState) AND lets the mail send-time check drop a still-queued password_reset_link mail.
  const reqs = await tx.get(db.collection("registrationRequests").where("accountId", "==", accountId));
  const remainingVerified = rest.docs.filter((x) => x.id !== emailId).length;
  const voided: string[] = [];
  for (const r of reqs.docs) {
    const x = r.data() as RegistrationRequestDoc;
    if (x.kind !== "password_reset" || x.status !== "approved" || x.delivery?.kind !== "email" || x.delivery.emailId !== emailId) continue;
    tx.update(r.ref, { status: "superseded", updatedAt: FieldValue.serverTimestamp() });
    voided.push(r.id);
  }
  tx.delete(ref);
  // 9.13: a removed "login mail" entry is never re-added automatically (and the holder is not prompted again).
  if (d.loginMail === true) tx.update(userRef(accountId), { loginMailRemovedVersion: u.loginIdVersion ?? 0 });
  if (d.status === "verified") {
    enqueueMail(tx, { type: "notify_email_removed", to: [{ kind: "address", email: String(d.email) }], data: { accountId, by } });
  }
  writeAudit(tx, { action: "notify_email.remove", actor, target: `users/${accountId}`, reason, details: { email: d.email, by, ...(voided.length ? { voidedResetRequests: voided } : {}) } });
  return { removed: true, remainingVerified };
}

export const sendTestNotificationDef = defineCallable({ schema: z.object({}).passthrough() }, async (_d, req) => {
  const s = await requireStaff(req);
  await hitLimits([{ key: `notifyTest:${s.accountId}`, max: 5, windowSeconds: 3600 }]);
  await db.runTransaction(async (tx) => {
    const u = await recheckStaffInTx(tx, s);
    enqueueMail(tx, { type: "notify_test", to: [accountRecipient(u)], data: { accountId: s.accountId } });
  });
  return { queued: true };
});

// ---------- admin ----------

export const adminListNotifyEmailsDef = defineCallable({ schema: z.object({ accountId: z.string().max(100) }) }, async (data, req) => {
  await requireStaff(req, { types: ["admin"] });
  return { emails: await listEmails(requireAccountId(data.accountId)) };
});

/** 9.8 관리자: delete only (never add), reason >= 5 chars, audit, mail to the removed address. */
export const adminRemoveNotifyEmailDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), emailId: z.string().min(1).max(64), reason: z.string().max(200) }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    if (!isValidReason(data.reason)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
    const id = requireAccountId(data.accountId);
    return db.runTransaction(async (tx) => {
      await recheckStaffInTx(tx, s);
      const u = await getUserTx(tx, id);
      if (!u) notFound("account_not_found");
      return removeEmailTx(tx, u, data.emailId, { accountId: s.accountId, authUid: s.uid }, "admin", data.reason.trim());
    });
  },
);
