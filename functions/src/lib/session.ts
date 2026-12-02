// Session validation for position (staff/admin) accounts and anonymous claimants (design.md 10.1, 9.11, 9.12).
import type { CallableRequest } from "firebase-functions/v2/https";
import type { Transaction } from "firebase-admin/firestore";
import { LIMITS, LOGIN_EMAIL_DOMAIN, type AccountType } from "../shared/constants";
import type { Actor, AuthAccount, UserAccount } from "../shared/types";
import { db } from "./firebase";
import { denied, fail } from "./errors";
import { adminTotpOff } from "./env";

export interface StaffSession {
  uid: string;
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  authTime: number; // seconds
}

export const loginEmailFor = (uid: string) => `${uid}@${LOGIN_EMAIL_DOMAIN}`;

type AuthData = NonNullable<CallableRequest["auth"]>;

/** Token-only checks (no Firestore): password provider, exact login email, 30-day age, admin TOTP. */
export function checkStaffToken(authData: AuthData | undefined, opts: { requireTotp?: boolean } = {}) {
  if (!authData) fail("unauthenticated", "unauthenticated");
  const t = authData.token as Record<string, any>;
  if (t.firebase?.sign_in_provider !== "password") denied("not_password_session");
  if (t.email !== loginEmailFor(authData.uid)) denied("login_email_mismatch");
  const authTime = Number(t.auth_time);
  if (!Number.isFinite(authTime) || Date.now() / 1000 >= authTime + LIMITS.sessionMaxDays * 86400) {
    fail("unauthenticated", "session_expired");
  }
  if (opts.requireTotp && t.firebase?.sign_in_second_factor !== "totp") denied("totp_required");
  return { uid: authData.uid, authTime };
}

export interface RequireStaffOptions {
  types?: AccountType[];
  /** Require sign-in (or reauth) within this many seconds (design: 5 min for sensitive actions). */
  recentAuthSeconds?: number;
}

/**
 * Validate a position-account session. Reads authAccounts/{uid}, which must be `active`.
 * Admin accounts additionally require a TOTP second factor (Q7), unless the dev switch is on (9.10.1 B).
 */
export async function requireStaff(req: CallableRequest, opts: RequireStaffOptions = {}): Promise<StaffSession> {
  const { uid, authTime } = checkStaffToken(req.auth);
  const snap = await db.doc(`authAccounts/${uid}`).get();
  const acc = snap.data() as AuthAccount | undefined;
  if (!acc || acc.status !== "active") denied("login_not_active");
  // Q7: admins need a TOTP sign-in, except in a listed dev project with ADMIN_TOTP=off (9.10.1 B).
  if (acc.accountType === "admin" && !adminTotpOff()) checkStaffToken(req.auth, { requireTotp: true });
  if (opts.types && !opts.types.includes(acc.accountType)) denied("wrong_account_type");
  if (opts.recentAuthSeconds && Date.now() / 1000 - authTime > opts.recentAuthSeconds) {
    fail("unauthenticated", "reauth_required");
  }
  return { uid, accountId: acc.accountId, accountType: acc.accountType, scopeCode: acc.scopeCode, authTime };
}

/**
 * Re-check inside a business transaction that the login link is still current (9.12):
 * authAccounts/{uid} active AND users/{accountId}.authUid === uid AND user status active.
 * Returns the user doc so callers can build an Actor. Must be called before any write in the tx.
 */
export async function recheckStaffInTx(tx: Transaction, s: StaffSession): Promise<UserAccount> {
  const [aSnap, uSnap] = await Promise.all([
    tx.get(db.doc(`authAccounts/${s.uid}`)),
    tx.get(db.doc(`users/${s.accountId}`)),
  ]);
  const a = aSnap.data() as AuthAccount | undefined;
  const u = uSnap.data() as UserAccount | undefined;
  if (!a || a.status !== "active" || a.accountId !== s.accountId) denied("login_not_active");
  if (!u || u.authUid !== s.uid || u.status !== "active") denied("login_not_active");
  return u;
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
