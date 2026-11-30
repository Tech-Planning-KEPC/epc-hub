// Login helpers: getMyAccount, getLoginEmail (9.11 응답 안정성), initialLogin (9.2), beforeSignIn (9.11 새 로그인 검사).
import { z } from "zod";
import { beforeUserSignedIn, HttpsError, type AuthBlockingEvent } from "firebase-functions/v2/identity";
import { LIMITS, REGION } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { denied } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { clientIp, loginEmailFor, requireStaff } from "../lib/session";
import { expIn, hmacHex, signToken } from "../lib/links";
import type { AuthAccount } from "../shared/types";
import { authAccountRef, normalizeAccountId, userRef, type UserDoc } from "./model";

export const REGISTER_TOKEN_HOURS = 2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- getMyAccount ----------

export const getMyAccountDef = defineCallable({ schema: z.object({}).passthrough() }, async (_data, req) => {
  const s = await requireStaff(req);
  const snap = await userRef(s.accountId).get();
  const u = snap.data() as UserDoc | undefined;
  if (!u || u.authUid !== s.uid || u.status !== "active") denied("login_not_active");
  const authTimeMs = s.authTime * 1000;
  if (!u.lastLoginAt || u.lastLoginAt.toMillis() < authTimeMs) {
    await userRef(s.accountId).update({ lastLoginAt: Timestamp.fromMillis(authTimeMs) }).catch(() => undefined);
  }
  return {
    accountId: u.accountId,
    accountType: u.accountType,
    scopeCode: u.scopeCode,
    label: u.label,
    holderName: u.holderName,
    holderPhone: u.holderPhone,
    status: u.status,
    holderRound: u.holderRound,
    openAssignments: u.openAssignments ?? 0,
  };
});

// ---------- getLoginEmail ----------

/** Stable fake address for unknown / unlinked ids: same shape as a real login address (28 hex chars). */
export const fakeLoginEmail = (accountId: string) => loginEmailFor(hmacHex("fake-login-email", accountId).slice(0, 28));

export const LOGIN_EMAIL_MIN_MS = 300;

export const getLoginEmailDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100) }) },
  async (data, req) => {
    const started = Date.now();
    const raw = data.accountId.trim().toLowerCase();
    try {
      await hitLimits([
        { key: `loginEmail:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 },
        { key: `loginEmail:id:${raw}`, max: 20, windowSeconds: 3600 },
        { key: `loginEmail:all`, max: 2000, windowSeconds: 86400 },
      ]);
      const id = normalizeAccountId(raw);
      let email = fakeLoginEmail(raw);
      if (id) {
        const u = (await userRef(id).get()).data() as UserDoc | undefined;
        if (u && u.status === "active" && u.authUid) email = loginEmailFor(u.authUid);
      }
      return { email };
    } finally {
      const left = LOGIN_EMAIL_MIN_MS - (Date.now() - started);
      if (left > 0) await sleep(left);
    }
  },
);

// ---------- initialLogin (9.2) ----------

export const initialLoginDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), password: z.string().max(200) }) },
  async (data, req) => {
    await hitLimits([{ key: `initialLogin:ip:${clientIp(req)}`, max: 10, windowSeconds: 3600 }]);
    const id = normalizeAccountId(data.accountId);
    if (!id) denied("invalid_login");
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef(id));
      const u = snap.data() as UserDoc | undefined;
      if (!u || u.status !== "unregistered") return null;
      const until = u.initialLoginUntil?.toMillis() ?? 0;
      if (Date.now() >= until) return null;
      if ((u.initialLoginFailures ?? 0) >= LIMITS.initialLoginMaxFailures) return null;
      if (data.password.trim().toLowerCase() !== id) {
        tx.update(userRef(id), { initialLoginFailures: FieldValue.increment(1) });
        return null;
      }
      return { holderRound: u.holderRound, requestNo: u.registrationRequestNo ?? 0, label: u.label, accountType: u.accountType };
    });
    // Same answer as a normal login failure for every refusal (9.2).
    if (!result) denied("invalid_login");
    const exp = expIn(REGISTER_TOKEN_HOURS / 24);
    const token = signToken({ p: "register", exp, a: id, r: result.holderRound, n: result.requestNo });
    return { token, accountId: id, label: result.label, accountType: result.accountType, expiresAt: exp * 1000 };
  },
);

// ---------- beforeSignIn (Identity Platform blocking function) ----------

/**
 * Refuses NEW password sign-ins whose Auth email is not the internal address of that uid, or whose login is
 * neither `active` nor `enrolling` (admin TOTP enrollment, before the op expires). Anonymous sign-ins pass.
 */
export async function beforeSignInHandler(event: Pick<AuthBlockingEvent, "data" | "additionalUserInfo" | "credential">) {
  const user = event.data;
  if (!user) throw new HttpsError("permission-denied", "login_blocked");
  const provider = event.additionalUserInfo?.providerId ?? event.credential?.providerId ?? null;
  const isAnonymous = !user.email && (user.providerData?.length ?? 0) === 0;
  if (isAnonymous && (provider === null || provider === "anonymous")) return;
  if (user.email !== loginEmailFor(user.uid)) throw new HttpsError("permission-denied", "login_blocked");
  const a = (await authAccountRef(user.uid).get()).data() as AuthAccount | undefined;
  if (a?.status === "active") return;
  if (a?.status === "enrolling" && (a.enrollingUntil?.toMillis() ?? 0) > Date.now()) return;
  throw new HttpsError("permission-denied", "login_blocked");
}

export const beforeSignIn = beforeUserSignedIn({ region: REGION }, (event) =>
  beforeSignInHandler(event),
);
