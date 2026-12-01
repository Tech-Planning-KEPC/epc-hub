// Claimant email verification (design.md 8.1 step 1, 10.3 이메일 확인 코드 / 이 기기 기억하기).
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { invalid, precondition } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { hmacHex, randomDigits, randomId } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { draftIdSchema, draftRef, emailKeyOf, isLocked, loadDraftInTx } from "./drafts";
import type { DraftDoc, VerifiedDeviceDoc } from "./types";

const emailSchema = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "email");

const codeHash = (code: string, draftId: string) => hmacHex("claimantEmailCode", code, draftId);
export const deviceDocId = (secret: string) => hmacHex("verifiedDevice", secret).slice(0, 48);
export const deviceRef = (secret: string) => db.doc(`verifiedDevices/${deviceDocId(secret)}`);

/** Email the code goes to: revision/cancel drafts are bound to the claim's email (6.6 step 5). */
function targetEmail(d: DraftDoc, input?: string): string {
  if (d.fixedEmail) return d.fixedEmail;
  const r = emailSchema.safeParse(input ?? "");
  if (!r.success) invalid("email_invalid");
  return r.data;
}

export const sendClaimantEmailCodeDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema, email: z.string().max(254).optional() }) },
  async ({ draftId, email }, req) => {
    const { uid } = requireAnonymous(req);
    // Read once outside to know the address for the per-address limit; re-checked inside the tx.
    const pre = (await draftRef(draftId).get()).data();
    if (!pre || pre.uid !== uid) precondition("draft_not_found");
    // 6.9.8: a draft being cleaned is refused before any rate-limit counter is charged (re-checked in the tx).
    if (pre.status === "cleaning") precondition("draft_expired");
    const to = targetEmail(pre, email);
    const key = emailKeyOf(to);
    // 10.3: 주소 1시간 5번, IP 1시간 20번, 익명 세션 1시간 5번, 전체 하루 500번.
    await hitLimits(
      [
        { key: `emailCode:addr:${key}`, max: 5, windowSeconds: 3600 },
        { key: `emailCode:ip:${clientIp(req)}`, max: 20, windowSeconds: 3600 },
        { key: `emailCode:uid:${uid}`, max: 5, windowSeconds: 3600 },
        { key: `emailCode:all`, max: 500, windowSeconds: 86400 },
      ],
      "email_code_rate_limited",
    );
    const code = randomDigits(6);
    await db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId);
      if (d.status !== "open") precondition("draft_submitted");
      if (isLocked(d)) precondition("submit_in_progress");
      // Reissue invalidates the previous code: hash, attempts, and expiry are replaced together.
      tx.update(draftRef(draftId), {
        emailCode: {
          hash: codeHash(code, draftId),
          email: to,
          expiresAt: Timestamp.fromMillis(Date.now() + LIMITS.emailCodeMinutes * 60_000),
          attempts: 0,
        },
      });
      // mailTypes.claimant_email_code requires the code in data (the mail module renders it).
      enqueueMail(tx, {
        type: "claimant_email_code",
        to: [{ kind: "address", email: to }],
        data: { code, minutes: LIMITS.emailCodeMinutes },
      });
    });
    return { sent: true, minutes: LIMITS.emailCodeMinutes };
  },
);

const verifySchema = z.object({
  draftId: draftIdSchema,
  code: z.string().regex(/^\d{6}$/).optional(),
  /** Remembered-device secret; when given (and no code), verification uses the device record. */
  deviceSecret: z.string().min(20).max(100).optional(),
  /** New drafts: the email the device secret should match. */
  email: z.string().max(254).optional(),
  rememberDevice: z.boolean().optional(),
  publicDevice: z.boolean().optional(),
});

type VerifyOutcome =
  | { ok: true; email: string; deviceSecret: string | null }
  | { ok: false; reason: string; attemptsLeft?: number };

export const verifyClaimantEmailDef = defineCallable({ schema: verifySchema }, async (input, req) => {
  const { uid } = requireAnonymous(req);
  const { draftId } = input;
  if (!input.code && !input.deviceSecret) invalid("code_required");

  const outcome: VerifyOutcome = await db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, draftId);
    if (d.status !== "open") precondition("draft_submitted");
    if (isLocked(d)) precondition("submit_in_progress");
    const now = Timestamp.now();

    if (input.code) {
      const c = d.emailCode;
      if (!c) return { ok: false, reason: "code_not_requested" };
      if (c.expiresAt.toMillis() <= now.toMillis()) return { ok: false, reason: "code_expired" };
      if (c.attempts >= LIMITS.emailCodeMaxAttempts) return { ok: false, reason: "code_attempts_exceeded" };
      if (codeHash(input.code, draftId) !== c.hash) {
        tx.update(draftRef(draftId), { "emailCode.attempts": c.attempts + 1 });
        return { ok: false, reason: "code_wrong", attemptsLeft: LIMITS.emailCodeMaxAttempts - c.attempts - 1 };
      }
      const emailKey = emailKeyOf(c.email);
      let deviceSecret: string | null = null;
      // 10.3: 기본은 꺼짐, 공용 기기 모드에서는 켤 수 없음.
      if (input.rememberDevice && !input.publicDevice) {
        deviceSecret = randomId(32);
        const dev: VerifiedDeviceDoc = {
          emailKey,
          secretHash: deviceDocId(deviceSecret),
          createdAt: now,
          expiresAt: Timestamp.fromMillis(now.toMillis() + LIMITS.verifiedDeviceDays * 86400_000),
          lastUsedAt: null,
        };
        tx.create(deviceRef(deviceSecret), dev);
      }
      tx.update(draftRef(draftId), {
        email: c.email,
        emailKey,
        emailVerifiedAt: now,
        emailVerifiedBy: "code",
        deviceVerifiedAt: null,
        emailCode: null,
        version: d.version + 1,
      });
      return { ok: true, email: c.email, deviceSecret };
    }

    // Remembered device: the secret must pair with this email (다른 이메일에는 쓸 수 없다).
    const email = d.fixedEmail ?? emailSchema.safeParse(input.email ?? "").data;
    if (!email) invalid("email_invalid");
    const devSnap = await tx.get(deviceRef(input.deviceSecret!));
    const dev = devSnap.data() as VerifiedDeviceDoc | undefined;
    if (!dev || dev.emailKey !== emailKeyOf(email) || dev.expiresAt.toMillis() <= now.toMillis()) {
      return { ok: false, reason: "device_not_recognized" };
    }
    // 수정·취소: 기억된 기기라도 90일이 지나면 다시 확인 (measured from the device record's creation).
    if (d.kind !== "new" && now.toMillis() - dev.createdAt.toMillis() > LIMITS.verifiedDeviceDays * 86400_000) {
      return { ok: false, reason: "device_not_recognized" };
    }
    tx.update(devSnap.ref, { lastUsedAt: now });
    tx.update(draftRef(draftId), {
      email,
      emailKey: emailKeyOf(email),
      emailVerifiedAt: now,
      emailVerifiedBy: "device",
      deviceVerifiedAt: dev.createdAt,
      emailCode: null,
      version: d.version + 1,
    });
    return { ok: true, email, deviceSecret: null };
  });

  if (!outcome.ok) precondition(outcome.reason, undefined, { attemptsLeft: outcome.attemptsLeft });
  return { verified: true, email: outcome.email, deviceSecret: outcome.deviceSecret };
});

// forgetDevice: 조회 화면의 [이 기기 잊기]. Always answers the same way.
export const forgetDeviceDef = defineCallable(
  { schema: z.object({ deviceSecret: z.string().min(20).max(100) }) },
  async ({ deviceSecret }) => {
    await deviceRef(deviceSecret).delete();
    return { forgotten: true };
  },
);
