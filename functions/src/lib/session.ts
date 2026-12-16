// Session validation for position (staff/admin) accounts and anonymous claimants (design.md 10.1, 9.11, 9.12).
import type { CallableRequest } from "firebase-functions/v2/https";
import type { Transaction } from "firebase-admin/firestore";
import { LIMITS, LOGIN_EMAIL_DOMAIN, type AccountType } from "../shared/constants";
import type { Actor, AuthAccount, UserAccount } from "../shared/types";
import { db } from "./firebase";
import { denied, fail } from "./errors";
import { adminTotpOff, passwordForceChangeOff } from "./env";
import { SESSION_JUDGMENT_VERSION } from "../entrypoints";

export interface StaffSession {
  uid: string;
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  authTime: number; // seconds
  /** The login still has to change an admin-set password (only when the caller opted in with allowMustChange). */
  mustChange: boolean;
  /** 9.10.2 지금 세션의 끝: the end of this auth session as judged by C (remembered key, else auth_time + 30 days). */
  sessionUntilMs: number;
}

/**
 * State of a login with respect to an admin-set password (9.14.2, 9.14.10 A):
 *   "ok"          normal login (or PASSWORD_FORCE_CHANGE=off in a listed dev project: never blocked, never expires)
 *   "must_change" mustChange === true and not past mustChangeUntil: only the password change (and own name) allowed
 *   "expired"     mustChange login past mustChangeUntil: nothing allowed (the daily job retires it later)
 */
export type LoginGate = "ok" | "must_change" | "expired";

export function loginGate(a: Pick<AuthAccount, "mustChange" | "mustChangeUntil"> | null | undefined, nowMs = Date.now()): LoginGate {
  if (!a || a.mustChange !== true || passwordForceChangeOff()) return "ok";
  const until = a.mustChangeUntil?.toMillis?.();
  if (typeof until === "number" && until <= nowMs) return "expired";
  return "must_change";
}

/** Throws for a gated login: expired always; must_change unless allowed. */
export function enforceLoginGate(a: Pick<AuthAccount, "mustChange" | "mustChangeUntil"> | null | undefined, allowMustChange = false): LoginGate {
  const g = loginGate(a);
  if (g === "expired") denied("password_change_expired");
  if (g === "must_change" && !allowMustChange) denied("password_change_required");
  return g;
}

export const loginEmailFor = (uid: string) => `${uid}@${LOGIN_EMAIL_DOMAIN}`;

type AuthData = NonNullable<CallableRequest["auth"]>;

// 9.10.2 F 되돌리기 하한: the marker constant lives in entrypoints.ts (read there by scripts/deploy.sh).
export { SESSION_JUDGMENT_VERSION };

/**
 * Throws when the deployed SESSION_JUDGMENT_VERSION differs from this build (9.10.2 F: deploy.sh always writes it, and
 * verify-live-judgment requires it on every serving revision). Unset or empty counts as different in a deployed
 * project (a direct `firebase deploy` without deploy.sh, forbidden by ch.13); it is allowed only under an emulator or
 * in a demo-* project (unit tests, E2E).
 */
export function assertSessionJudgmentVersion(env: NodeJS.ProcessEnv = process.env) {
  const v = env.SESSION_JUDGMENT_VERSION;
  if (v === String(SESSION_JUDGMENT_VERSION)) return;
  if (v === undefined || v === "") {
    const project = env.GCLOUD_PROJECT ?? env.GCP_PROJECT ?? "";
    const emulator = env.FUNCTIONS_EMULATOR === "true" || !!env.FIRESTORE_EMULATOR_HOST;
    if (emulator || project.startsWith("demo-")) return;
  }
  fail("unavailable", "session_judgment_version_mismatch", "서버 설정 오류입니다. 관리자에게 알려 주세요.");
}

/**
 * Token-only checks (no Firestore): password provider, exact login email, integer auth_time, admin TOTP.
 * The session age is judged later from authAccounts (judgeSession, 9.10.2 C).
 */
export function checkStaffToken(authData: AuthData | undefined, opts: { requireTotp?: boolean } = {}) {
  if (!authData) fail("unauthenticated", "unauthenticated");
  const t = authData.token as Record<string, any>;
  if (t.firebase?.sign_in_provider !== "password") denied("not_password_session");
  if (t.email !== loginEmailFor(authData.uid)) denied("login_email_mismatch");
  const authTime = t.auth_time;
  // C: a non-integer auth_time is refused (rules: `t is int`).
  if (typeof authTime !== "number" || !Number.isInteger(authTime)) fail("unauthenticated", "session_expired");
  if (opts.requireTotp && t.firebase?.sign_in_second_factor !== "totp") denied("totp_required");
  return { uid: authData.uid, authTime: authTime as number };
}

// ---------- 9.10.2 C 판정 (same rule as firestore.rules sessionAlive()) ----------

/** Clock margin (ms) between Firebase Auth and Firestore commit time for the "end every session" boundary (C 1). */
export const SESSIONS_ENDED_MARGIN_MS = 2000;

export type SessionRefusal = "session_expired" | "remember_expired" | "session_released";

export type SessionVerdict =
  | { ok: true; sessionUntilMs: number; remembered: boolean }
  | { ok: false; step: 1 | 3 | 4; reason: SessionRefusal };

type JudgedAccount = Pick<AuthAccount, "accountType" | "rememberUntil" | "sessionsEndedAt">;

const ms = (v: unknown): number | null => {
  const f = (v as { toMillis?: () => number } | null | undefined)?.toMillis;
  return typeof f === "function" ? f.call(v) : null;
};

/**
 * C 1 -> 2 -> 3 -> 4 for one auth session (`authTime` = integer seconds; callers checked that already):
 *  1. sessionsEndedAt set and authTime*1000 <= sessionsEndedAt(ms) + 2000 -> refused
 *  2. admin -> skip the map
 *  3. key String(authTime) in rememberUntil -> valid iff now < value
 *  4. otherwise valid iff now < (authTime + 30 days)
 * Step 3 returns "remember_expired" provisionally; refusalReason() refines it with the device docs.
 */
export function judgeSession(a: JudgedAccount, authTime: number, nowMs = Date.now()): SessionVerdict {
  if (!Number.isInteger(authTime)) return { ok: false, step: 4, reason: "session_expired" };
  const ended = ms(a.sessionsEndedAt);
  if (ended !== null && authTime * 1000 <= ended + SESSIONS_ENDED_MARGIN_MS) return { ok: false, step: 1, reason: "session_released" };
  const map = a.accountType === "admin" ? {} : (a.rememberUntil ?? {});
  const k = String(authTime);
  if (Object.prototype.hasOwnProperty.call(map, k)) {
    const until = ms(map[k]);
    if (until !== null && nowMs < until) return { ok: true, sessionUntilMs: until, remembered: true };
    return { ok: false, step: 3, reason: "remember_expired" };
  }
  const until = (authTime + LIMITS.sessionMaxDays * 86400) * 1000;
  if (nowMs < until) return { ok: true, sessionUntilMs: until, remembered: false };
  return { ok: false, step: 4, reason: "session_expired" };
}

/**
 * 거부 사유 판정 (C, refusals only): a step-3 refusal is "session_released" unless a device bound to that key ended
 * by expiry (or is past its expiry without an end mark); a missing device (moved by a rebind) is "session_released".
 */
export async function refusalReason(uid: string, authTime: number, v: Extract<SessionVerdict, { ok: false }>, nowMs = Date.now()): Promise<SessionRefusal> {
  if (v.step !== 3) return v.reason;
  const snap = await db.collection(`authAccounts/${uid}/devices`).where("authTimeKey", "==", authTime).get();
  if (snap.empty) return "session_released";
  let expired = false;
  for (const d of snap.docs) {
    const endedAt = d.get("endedAt");
    const reason = d.get("endReason");
    if (endedAt && reason !== "expired") return "session_released";
    const exp = ms(d.get("expiresAt"));
    if ((endedAt && reason === "expired") || (exp !== null && exp <= nowMs)) expired = true;
  }
  return expired ? "remember_expired" : "session_released";
}

/** Throw the session refusal (code + details the web uses: authTime, retiredFor). */
export function refuseSession(reason: SessionRefusal | "login_not_active", authTime: number | null, extra: Record<string, unknown> = {}): never {
  if (reason === "login_not_active") fail("permission-denied", "login_not_active", undefined, { authTime, ...extra });
  fail("unauthenticated", reason, undefined, { authTime, ...extra });
}

async function refuseLogin(uid: string, authTime: number, a: AuthAccount | undefined): Promise<never> {
  return refuseSession("login_not_active", authTime, { retiredFor: a?.status === "retired" ? (a.retiredFor ?? null) : null });
}

/** Judge and throw the C refusal for this login doc (async because of the reason lookup). */
export async function assertSessionAlive(uid: string, authTime: number, a: AuthAccount, nowMs = Date.now()): Promise<number> {
  const v = judgeSession(a, authTime, nowMs);
  if (v.ok) return v.sessionUntilMs;
  return refuseSession(await refusalReason(uid, authTime, v, nowMs), authTime);
}

export interface RequireStaffOptions {
  types?: AccountType[];
  /** Require sign-in (or reauth) within this many seconds (design: 5 min for sensitive actions). */
  recentAuthSeconds?: number;
  /**
   * 9.14.10 A: a login with an admin-set password (`mustChange`) is refused everywhere (code
   * "password_change_required") unless the callable opts in here. Opt in ONLY for finishing the password change and
   * the minimal self lookup (own account name). Expired admin-set logins are refused even with this option.
   */
  allowMustChange?: boolean;
}

/**
 * Validate a position-account session. Reads authAccounts/{uid}, which must be `active`; then the session judgment
 * (9.10.2 C: boundary, remembered key, 30 days). Admin accounts additionally require a TOTP second factor (Q7),
 * unless the dev switch is on (9.10.1 B).
 */
export async function requireStaff(req: CallableRequest, opts: RequireStaffOptions = {}): Promise<StaffSession> {
  const { uid, authTime } = checkStaffToken(req.auth);
  const snap = await db.doc(`authAccounts/${uid}`).get();
  const acc = snap.data() as AuthAccount | undefined;
  if (!acc || acc.status !== "active") return refuseLogin(uid, authTime, acc);
  const gate = enforceLoginGate(acc, opts.allowMustChange);
  // Q7: admins need a TOTP sign-in, except in a listed dev project with ADMIN_TOTP=off (9.10.1 B).
  if (acc.accountType === "admin" && !adminTotpOff()) checkStaffToken(req.auth, { requireTotp: true });
  const sessionUntilMs = await assertSessionAlive(uid, authTime, acc);
  if (opts.types && !opts.types.includes(acc.accountType)) denied("wrong_account_type");
  if (opts.recentAuthSeconds && Date.now() / 1000 - authTime > opts.recentAuthSeconds) {
    fail("unauthenticated", "reauth_required", undefined, { sessionUntil: sessionUntilMs });
  }
  return {
    uid,
    accountId: acc.accountId,
    accountType: acc.accountType,
    scopeCode: acc.scopeCode,
    authTime,
    mustChange: gate === "must_change",
    sessionUntilMs,
  };
}

/**
 * Re-check inside a business transaction that the login link is still current (9.12):
 * authAccounts/{uid} active AND users/{accountId}.authUid === uid AND user status active, and the session judgment
 * (9.10.2 C) on the login doc read in this transaction (a release committed after requireStaff is seen here).
 * Also re-checks the admin-set password gate (9.14.10 A 업무 커밋): a login that became `mustChange` (or expired) after
 * requireStaff is refused, unless `opts.allowMustChange` (password change completion only).
 * Returns the user doc so callers can build an Actor. Must be called before any write in the tx.
 */
export async function recheckStaffInTx(tx: Transaction, s: StaffSession, opts: { allowMustChange?: boolean } = {}): Promise<UserAccount> {
  return (await recheckStaffLoginInTx(tx, s, opts)).u;
}

/** recheckStaffInTx that also returns the login doc it read (for callers that update it in the same transaction). */
export async function recheckStaffLoginInTx(
  tx: Transaction,
  s: StaffSession,
  opts: { allowMustChange?: boolean } = {},
): Promise<{ u: UserAccount; a: AuthAccount; sessionUntilMs: number }> {
  const [aSnap, uSnap] = await Promise.all([
    tx.get(db.doc(`authAccounts/${s.uid}`)),
    tx.get(db.doc(`users/${s.accountId}`)),
  ]);
  const a = aSnap.data() as AuthAccount | undefined;
  const u = uSnap.data() as UserAccount | undefined;
  if (!a || a.status !== "active" || a.accountId !== s.accountId) return refuseLogin(s.uid, s.authTime, a);
  enforceLoginGate(a, opts.allowMustChange);
  if (!u || u.authUid !== s.uid || u.status !== "active") return refuseLogin(s.uid, s.authTime, a);
  const sessionUntilMs = await assertSessionAlive(s.uid, s.authTime, a);
  return { u, a, sessionUntilMs };
}

export function actorOf(s: StaffSession, u: UserAccount): Actor {
  return { accountId: s.accountId, authUid: s.uid, holderRound: u.holderRound, holderName: u.holderName };
}

/** Anonymous claimant session (design.md 10.3). */
export function requireAnonymous(req: CallableRequest): { uid: string } {
  if (!req.auth) fail("unauthenticated", "unauthenticated");
  const t = req.auth.token as Record<string, any>;
  if (t.firebase?.sign_in_provider !== "anonymous") denied("anonymous_required");
  return { uid: req.auth.uid };
}

/**
 * Client IP for rate limiting. Google's front end APPENDS the address it received the request from to any
 * X-Forwarded-For the client sent, so only the LAST entry is trustworthy; earlier entries are client-controlled.
 */
export function clientIp(req: CallableRequest): string {
  const raw = req.rawRequest;
  const fwd = raw?.headers?.["x-forwarded-for"];
  const joined = Array.isArray(fwd) ? fwd.join(",") : fwd;
  const parts = (joined ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return parts[parts.length - 1] || raw?.ip || "unknown";
}
