// Claimant email verification (design.md 8.1 step 1, 10.3 이메일 확인 코드 / 기기 기억 (1.16 Q53)).
import { z } from "zod";
import { LIMITS } from "../shared/constants";
import { db, Timestamp } from "../lib/firebase";
import { defineCallable } from "../lib/callable";
import { clientIp, requireAnonymous } from "../lib/session";
import { invalid, precondition, tooMany } from "../lib/errors";
import { hitLimits, prepareLimits, rateLimitsOff } from "../lib/rateLimit";
import { hmacHex, randomDigits, randomId } from "../lib/links";
import { enqueueMail } from "../lib/mailEvents";
import { requireReportAppCheck } from "../lib/problemReportPolicy";
import { pacificDate } from "../shared/time";
import {
  DRAFT_KINDS,
  LOOKUP_VIEW_MS,
  deviceUsable,
  draftIdSchema,
  draftRef,
  emailKeyOf,
  isLocked,
  loadDraftInTx,
  verifiedDeviceRef,
} from "./drafts";
import type { DraftDoc, VerifiedDeviceDoc } from "./types";

const emailSchema = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "email");

const codeHash = (code: string, draftId: string) => hmacHex("claimantEmailCode", code, draftId);
export const deviceDocId = (secret: string) => hmacHex("verifiedDevice", secret).slice(0, 48);
export const deviceRef = (secret: string) => verifiedDeviceRef(deviceDocId(secret));
const deviceSecretSchema = z.string().min(20).max(100);

/** Email the code goes to: revision/cancel drafts are bound to the claim's email (6.6 step 5). */
function targetEmail(d: DraftDoc, input?: string): string {
  if (d.fixedEmail) return d.fixedEmail;
  const r = emailSchema.safeParse(input ?? "");
  if (!r.success) invalid("email_invalid");
  return r.data;
}

/** A lookup draft is verified once; its 30-minute window is never renewed by a second code (make a new lookup draft). */
const lookupVerified = (d: DraftDoc) => d.kind === "lookup" && !!d.emailVerifiedAt;

async function sendReportCode(draftId: string, uid: string, email: string, ip: string, requestId: string) {
  const request = draftRef(draftId).collection("reportCodeRequests").doc(requestId);
  return db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, draftId, ["report"]);
    const prior = await tx.get(request);
    if (prior.exists) {
      if (prior.get("emailKey") !== emailKeyOf(email)) invalid("request_email_changed");
      return { sent: true, minutes: Number(prior.get("minutes")) };
    }
    if (d.status !== "open" || d.emailVerifiedAt) precondition("draft_submitted");
    const now = Date.now();
    if (now - (d.reportCodeIssuedAt?.toMillis() ?? 0) < 60000) tooMany("email_code_rate_limited");
    const day = pacificDate(new Date(now));
    const limits = await prepareLimits(tx, [
      ...(rateLimitsOff() ? [] : [
        { key: "emailCode:addr:" + emailKeyOf(email), max: 5, windowSeconds: 3600 },
        { key: "emailCode:ip:" + ip, max: 20, windowSeconds: 3600 },
        { key: "emailCode:uid:" + uid, max: 5, windowSeconds: 3600 },
        { key: "emailCode:all", max: 500, windowSeconds: 86400 },
      ]),
      { key: "reportCode:all:" + day, max: 100, windowSeconds: 172800, dateScoped: true },
    ], now);
    if (limits.over) tooMany("email_code_rate_limited");
    const code = randomDigits(6);
    const generation = (d.reportCodeGeneration ?? 0) + 1;
    const expiresMs = Math.min(d.expiresAt.toMillis(), now + LIMITS.emailCodeMinutes * 60_000);
    const minutes = Math.ceil((expiresMs - now) / 60_000);
    if (minutes <= 0) precondition("draft_expired");
    limits.commit();
    tx.create(request, { emailKey: emailKeyOf(email), minutes, expiresAt: d.expiresAt });
    tx.update(draftRef(draftId), {
      emailCode: { hash: codeHash(code, draftId), email, expiresAt: Timestamp.fromMillis(expiresMs), attempts: 0 },
      reportCodeGeneration: generation,
      reportCodeIssuedAt: Timestamp.fromMillis(now),
    });
    enqueueMail(tx, {
      type: "claimant_email_code",
      to: [{ kind: "address", email }],
      data: { code, minutes, reportDraftId: draftId, purpose: "report", generation, expiresAt: Timestamp.fromMillis(expiresMs) },
    });
    return { sent: true, minutes };
  });
}

export const sendClaimantEmailCodeDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema, email: z.string().max(254).optional(), requestId: z.string().regex(/^[A-Za-z0-9_-]{12,60}$/).optional() }) },
  async ({ draftId, email, requestId }, req) => {
    const { uid } = requireAnonymous(req);
    // Read once outside to know the address for the per-address limit; re-checked inside the tx.
    const pre = (await draftRef(draftId).get()).data();
    if (!pre || pre.uid !== uid) precondition("draft_not_found");
    // 6.9.8: a draft being cleaned is refused before any rate-limit counter is charged (re-checked in the tx).
    // Lookup drafts past their preparation deadline get no code either (10.3: the screen makes a new lookup draft).
    if (pre.status === "cleaning") precondition("draft_expired");
    if (pre.status === "open" && pre.expiresAt.toMillis() <= Date.now()) precondition("draft_expired");
    if (!(DRAFT_KINDS.emailCode as readonly string[]).includes(pre.kind)) precondition("draft_wrong_kind");
    if (lookupVerified(pre)) precondition("lookup_already_verified");
    const to = targetEmail(pre, email);
    if (pre.kind === "report") {
      requireReportAppCheck(req);
      if (!requestId) invalid("request_id_required");
      return sendReportCode(draftId, uid, to, clientIp(req), requestId);
    }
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
    const minutes = await db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId, DRAFT_KINDS.emailCode);
      if (d.status !== "open") precondition("draft_submitted");
      if (isLocked(d)) precondition("submit_in_progress");
      if (lookupVerified(d)) precondition("lookup_already_verified");
      const nowMs = Date.now();
      // Lookup: the code never outlives the preparation deadline (expiresAt before verification).
      let expiresMs = nowMs + LIMITS.emailCodeMinutes * 60_000;
      if (d.kind === "lookup") expiresMs = Math.min(expiresMs, d.expiresAt.toMillis());
      const mins = Math.max(1, Math.ceil((expiresMs - nowMs) / 60_000));
      // Reissue invalidates the previous code: hash, attempts, and expiry are replaced together.
      tx.update(draftRef(draftId), {
        emailCode: { hash: codeHash(code, draftId), email: to, expiresAt: Timestamp.fromMillis(expiresMs), attempts: 0 },
      });
      // mailTypes.claimant_email_code requires the code in data (the mail module renders it).
      enqueueMail(tx, {
        type: "claimant_email_code",
        to: [{ kind: "address", email: to }],
        data: { code, minutes: mins },
      });
      return mins;
    });
    return { sent: true, minutes };
  },
);

const verifySchema = z.object({
  draftId: draftIdSchema,
  code: z.string().regex(/^\d{6}$/).optional(),
  /** Remembered-device secret; when given (and no code), verification uses the device record ("new" drafts only). */
  deviceSecret: deviceSecretSchema.optional(),
  /** New drafts: the email the device secret should match. */
  email: z.string().max(254).optional(),
  /** 공용 기기 모드: no device is issued or used, and the draft remembers the mode. */
  publicDevice: z.boolean().optional(),
});

type VerifyOutcome =
  | { ok: true; email: string; deviceSecret: string | null; expiresAt: number }
  | { ok: false; reason: string; attemptsLeft?: number };

export const verifyClaimantEmailDef = defineCallable({ schema: verifySchema }, async (input, req) => {
  const { uid } = requireAnonymous(req);
  const { draftId } = input;
  if (!input.code && !input.deviceSecret) invalid("code_required");

  const outcome: VerifyOutcome = await db.runTransaction(async (tx) => {
    const d = await loadDraftInTx(tx, uid, draftId, DRAFT_KINDS.emailCode);
    if (d.status !== "open") precondition("draft_submitted");
    if (isLocked(d)) precondition("submit_in_progress");
    const now = Timestamp.now();
    if (d.kind === "report") requireReportAppCheck(req);
    const publicDevice = input.publicDevice === true || d.publicDevice === true;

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
      // 10.3 기기 기억 발급 (Q53): automatic on a CODE verification of a "new" draft outside public-device mode.
      // Never from lookup/revision/cancel drafts, never backdated from earlier verifications.
      if (d.kind === "new" && !publicDevice) {
        deviceSecret = randomId(32);
        const dev: VerifiedDeviceDoc = {
          emailKey,
          secretHash: deviceDocId(deviceSecret),
          issuedAt: now,
          expiresAt: Timestamp.fromMillis(now.toMillis() + LIMITS.verifiedDeviceDays * 86400_000),
          status: "active",
        };
        tx.create(deviceRef(deviceSecret), dev);
      }
      // Lookup (10.3 조회 기한): the window is fixed here, once, from the verification time.
      const expiresAt = (d.kind === "lookup" || d.kind === "report") ? Timestamp.fromMillis(now.toMillis() + LOOKUP_VIEW_MS) : d.expiresAt;
      tx.update(draftRef(draftId), {
        email: c.email,
        emailKey,
        emailVerifiedAt: now,
        emailVerifiedBy: "code",
        verifiedDeviceId: null,
        emailCode: null,
        expiresAt,
        ...(input.publicDevice === true ? { publicDevice: true } : {}),
        version: d.version + 1,
      });
      return { ok: true, email: c.email, deviceSecret, expiresAt: expiresAt.toMillis() };
    }

    // Remembered device: "new" drafts only, never in public-device mode (lookup/revision/cancel always need a code).
    if (d.kind !== "new") return { ok: false, reason: "device_not_allowed" };
    if (publicDevice) {
      // The request said 공용 기기: remember that on the draft so no later device attempt is accepted either.
      if (input.publicDevice === true && d.publicDevice !== true) tx.update(draftRef(draftId), { publicDevice: true });
      return { ok: false, reason: "device_not_allowed" };
    }
    // The secret must pair with this email (다른 이메일에는 쓸 수 없다).
    const email = emailSchema.safeParse(input.email ?? "").data;
    if (!email) invalid("email_invalid");
    const emailKey = emailKeyOf(email);
    const devSnap = await tx.get(deviceRef(input.deviceSecret!));
    if (!deviceUsable(devSnap.data(), emailKey, now.toMillis())) return { ok: false, reason: "device_not_recognized" };
    // Using a device never extends it (original 90 days). The draft keeps the record's server id, not the secret.
    tx.update(draftRef(draftId), {
      email,
      emailKey,
      emailVerifiedAt: now,
      emailVerifiedBy: "device",
      verifiedDeviceId: devSnap.id,
      emailCode: null,
      version: d.version + 1,
    });
    return { ok: true, email, deviceSecret: null, expiresAt: d.expiresAt.toMillis() };
  });

  if (!outcome.ok) precondition(outcome.reason, undefined, { attemptsLeft: outcome.attemptsLeft });
  return { verified: true, email: outcome.email, deviceSecret: outcome.deviceSecret, expiresAt: outcome.expiresAt };
});

// forgetDevice: [이 기기 잊기] (작성·조회 화면). No code needed: the browser's secret revokes only its own record.
// Always answers the same way.
export const forgetDeviceDef = defineCallable({ schema: z.object({ deviceSecret: deviceSecretSchema }) }, async ({ deviceSecret }) => {
  const ref = deviceRef(deviceSecret);
  await db.runTransaction(async (tx) => {
    const dev = (await tx.get(ref)).data();
    if (dev && dev.status !== "revoked") tx.update(ref, { status: "revoked", revokedAt: Timestamp.now() });
  });
  return { forgotten: true };
});

// setDraftPublicDevice: the screen's 공용 기기 체크 changed on a new draft (10.3 공용 기기로 바꾸면). Turning it on stops
// remembered-device use on this draft; a draft verified by a device loses that verification and must verify by code
// (a code verification stays). It never touches the browser's stored secret.
export const setDraftPublicDeviceDef = defineCallable(
  { schema: z.object({ draftId: draftIdSchema, publicDevice: z.boolean().optional() }) },
  async ({ draftId, publicDevice: on }, req) => {
    const { uid } = requireAnonymous(req);
    const publicDevice = on ?? true;
    return db.runTransaction(async (tx) => {
      const d = await loadDraftInTx(tx, uid, draftId, DRAFT_KINDS.publicDevice);
      if (d.status !== "open") precondition("draft_submitted");
      if (isLocked(d)) precondition("submit_in_progress");
      const clear = publicDevice && d.emailVerifiedBy === "device";
      tx.update(draftRef(draftId), {
        publicDevice,
        ...(clear ? { email: null, emailKey: null, emailVerifiedAt: null, emailVerifiedBy: null, verifiedDeviceId: null } : {}),
        version: d.version + 1,
      });
      return { publicDevice, verificationCleared: clear };
    });
  },
);
