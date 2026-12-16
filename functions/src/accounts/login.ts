// Login helpers: getMyAccount, getLoginEmail (9.11 응답 안정성), getLoginStage (9.14.4), beforeSignIn (9.11 새 로그인 검사).
// The initial login of 9.2 (account code as password + login mail code) is removed by 9.14.4.
import { z } from "zod";
import { beforeUserSignedIn, HttpsError, type AuthBlockingEvent } from "firebase-functions/v2/identity";
import { REGION } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { Timestamp } from "../lib/firebase";
import { denied } from "../lib/errors";
import { hitLimits } from "../lib/rateLimit";
import { clientIp, loginEmailFor, loginGate, requireStaff } from "../lib/session";
import { hmacHex } from "../lib/links";
import type { AuthAccount } from "../shared/types";
import { authAccountRef, notifyEmailsCol, userRef, type UserDoc } from "./model";
import { normalizeLoginId } from "./loginIds";
import { readRememberSwitchForDisplay } from "./remember";
import { loginAccountOf, lookupAddress } from "./addressReservations";

// ---------- getMyAccount ----------

/** Is the current login id a verified "login mail" notify entry? (9.13 새 로그인 메일 확인 안내) */
export async function loginMailState(u: UserDoc) {
  const es = await notifyEmailsCol(u.accountId).where("loginMail", "==", true).get();
  const verified = !!u.loginId && es.docs.some((d) => d.get("email") === u.loginId && d.get("status") === "verified");
  const removed = u.loginMailRemovedVersion != null && u.loginMailRemovedVersion === (u.loginIdVersion ?? 0);
  return { loginMailVerified: verified, loginMailPrompt: !!u.loginId && !verified && !removed };
}

export const getMyAccountDef = defineCallable({ schema: z.object({}).passthrough() }, async (_data, req) => {
  // 9.14.10 A: a mustChange login may read its own account name (the password change screen needs it).
  // 9.10.2 C: a refused session gets the reason code (session_expired, remember_expired, session_released,
  // login_not_active + retiredFor) with the judged auth_time in the error details (lib/session.ts).
  const s = await requireStaff(req, { allowMustChange: true });
  const [snap, login, rememberDevice] = await Promise.all([userRef(s.accountId).get(), authAccountRef(s.uid).get(), readRememberSwitchForDisplay()]);
  // 9.10.2 B/F: the screen's expiry timer and remaining-period notice use only sessionUntil; serverTime lets it
  // correct the device clock. features.rememberDevice is the effective switch (off acts as paused once opened).
  const session = { authTime: s.authTime, sessionUntil: s.sessionUntilMs, serverTime: Date.now(), features: { rememberDevice } };
  const u = snap.data() as UserDoc | undefined;
  if (!u || u.authUid !== s.uid || u.status !== "active") denied("login_not_active");
  // 9.14.2 dev (PASSWORD_FORCE_CHANGE=off): the screen offers the change with [나중에] for admin-set passwords.
  const adminSetPassword = (login.data() as AuthAccount | undefined)?.origin === "admin_set";
  // mustChange: only the account's name (9.14.10 A 허용: 변경 완료와 자기 계정 이름 조회만).
  // Same keys as below so the web session shape stays stable; holder data is withheld.
  if (s.mustChange) {
    return {
      accountId: u.accountId,
      accountType: u.accountType,
      scopeCode: u.scopeCode,
      label: u.label,
      holderName: null,
      holderPhone: null,
      status: u.status,
      holderRound: u.holderRound,
      openAssignments: 0,
      loginId: null,
      mustChange: true,
      adminSetPassword,
      loginMailVerified: false,
      loginMailPrompt: false,
      ...session,
    };
  }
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
    loginId: u.loginId ?? null,
    mustChange: false,
    adminSetPassword,
    ...(await loginMailState(u)),
    ...session,
  };
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `fn`, then waits so the whole call takes at least `minMs` (same timing whatever the outcome). */
async function withMinTime<T>(minMs: number, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await fn();
  } finally {
    const left = minMs - (Date.now() - started);
    if (left > 0) await sleep(left);
  }
}

/** Key of the per-id limit: the account code when the id resolves, else the normalized (or raw) input (9.13 한도). */
const idLimitKey = (u: UserDoc | null, normalized: string | null, raw: string) => (u ? `acct:${u.accountId}` : `in:${normalized ?? raw}`);

// ---------- getLoginEmail / getLoginStage (9.11, 9.14.4 1), 9.14.7) ----------

/** Stable fake address for unknown / unlinked ids: same shape as a real login address (28 hex chars). */
export const fakeLoginEmail = (key: string) => loginEmailFor(hmacHex("fake-login-email", key).slice(0, 28));

export const LOGIN_EMAIL_MIN_MS = 300;
export const LOGIN_STAGE_MIN_MS = 300;

/**
 * Resolve a typed address for login (9.14.7 로그인 처리): the primary login id OR a valid active login alias.
 * Limits (9.11 / 9.14.4: IP 30/h, global 2,000/day, per id 20/h) are counted under `prefix`; the per-id limit counts
 * the primary id and the alias of one account together (9.14.10 E). Returns the lookup and the login account (if any).
 */
async function resolveForLogin(req: Parameters<typeof clientIp>[0], rawInput: string, prefix: string) {
  const raw = rawInput.trim().toLowerCase();
  // IP and global limits first, whether or not the id exists (9.13 요청 한도).
  await hitLimits([
    { key: `${prefix}:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 },
    { key: `${prefix}:all`, max: 2000, windowSeconds: 86400 },
  ]);
  const id = normalizeLoginId(raw);
  const l = id ? await lookupAddress(id) : null;
  const owner = l?.owner ?? null;
  await hitLimits([{ key: `${prefix}:${idLimitKey(owner?.user ?? null, id, raw)}`, max: 20, windowSeconds: 3600 }]);
  // Login is by the full address only; a bare account code never resolves (2.2).
  const u = loginAccountOf(l);
  const email = u && u.status === "active" && u.authUid ? loginEmailFor(u.authUid) : fakeLoginEmail(id ?? raw);
  return { l, owner, email };
}

export const getLoginEmailDef = defineCallable({ schema: z.object({ loginId: z.string().max(300) }) }, async (data, req) =>
  withMinTime(LOGIN_EMAIL_MIN_MS, async () => {
    const { email } = await resolveForLogin(req, data.loginId, "loginEmail");
    return { email };
  }),
);

export type LoginStage = { stage: "password"; email: string; rememberEnabled: boolean } | { stage: "register"; loginId: string } | { stage: "pending" };

/**
 * 9.14.4 1) login screen step one: the PRIMARY login id of an unregistered account opens the registration form, a
 * pending one shows "검토 중", everything else (active, unknown, suspended, any alias) gets the password field with
 * the same (real or fake) address as getLoginEmail. A personal email (alias) never opens registration (9.14.7).
 * Known, accepted limit: anyone who knows a login id learns whether that account is unregistered.
 */
export const getLoginStageDef = defineCallable({ schema: z.object({ loginId: z.string().max(300) }) }, async (data, req) =>
  withMinTime(LOGIN_STAGE_MIN_MS, async (): Promise<LoginStage> => {
    const { owner, email } = await resolveForLogin(req, data.loginId, "loginStage");
    if (owner?.kind === "primary") {
      if (owner.user.status === "unregistered") return { stage: "register", loginId: owner.user.loginId! };
      if (owner.user.status === "pending_approval" && !owner.user.operatorRecoveryId) return { stage: "pending" };
    }
    // 9.10.2 A/F: the "이 기기 기억하기" date field is shown only while the switch is `on` (same for every id).
    return { stage: "password", email, rememberEnabled: (await readRememberSwitchForDisplay()) === "on" };
  }),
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
  // 9.14.2: an admin-set password past its 7-day deadline cannot sign in (the daily job retires the login later).
  if (a?.status === "active") {
    if (loginGate(a) === "expired") throw new HttpsError("permission-denied", "login_blocked");
    return;
  }
  if (a?.status === "enrolling" && (a.enrollingUntil?.toMillis() ?? 0) > Date.now()) return;
  throw new HttpsError("permission-denied", "login_blocked");
}

export const beforeSignIn = beforeUserSignedIn({ region: REGION }, (event) =>
  beforeSignInHandler(event),
);
