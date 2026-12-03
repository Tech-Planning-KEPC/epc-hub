// Admin SDK access to the emulators, through the compiled functions package (same firebase-admin app as the
// functions code we call for mail rendering). Build first: npm run build -w functions (e2e-emulators.sh does).
import { createRequire } from "node:module";
import { resolve } from "node:path";
import "./env";

const require = createRequire(import.meta.url);
const LIB = resolve(import.meta.dirname, "../../../functions/lib");
export const fnLib = <T = any>(rel: string): T => require(resolve(LIB, rel)) as T;

const fb = fnLib<{ db: FirebaseFirestore.Firestore }>("lib/firebase.js");
export const db = fb.db;

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 500): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

export const getClaim = async (claimId: string) => (await db.doc(`claims/${claimId}`).get()).data() as any;

export async function claimIdByNo(claimNo: string): Promise<string> {
  return waitFor(`claim ${claimNo}`, async () => {
    const q = await db.collection("claims").where("claimNo", "==", claimNo).limit(1).get();
    return q.empty ? null : q.docs[0].id;
  });
}

/**
 * Rate limits are per IP and every browser here is 127.0.0.1: reset them between tests
 * (rateLimits: lib/rateLimit; claimantLimits: submit quota 30 per IP per day, claimant/decisions).
 */
export async function clearRateLimits() {
  const snaps = await Promise.all(["rateLimits", "claimantLimits"].map((c) => db.collection(c).get()));
  const w = db.bulkWriter();
  snaps.flatMap((s) => s.docs).forEach((d) => w.delete(d.ref));
  await w.close();
}

const fbAuth = fnLib<{ auth: import("firebase-admin/auth").Auth }>("lib/firebase.js").auth;

export interface StaffSeed {
  accountId: string;
  uid: string;
  accountType: "dept" | "chair" | "finance" | "admin";
  scopeCode: string | null;
  label: string;
  holderName: string;
  loginId: string;
  /** Auth user password; omit for an account that is only used through server handlers (no browser login). */
  password?: string;
}

/**
 * An active position account with a linked login, like setup/seed-accounts.ts (users + loginIds + authAccounts
 * [+ Auth user]). For accounts a spec owns alone (admin-set passwords, self reset), so shared accounts stay intact.
 */
export async function seedStaffAccount(a: StaffSeed) {
  const { createHash } = await import("node:crypto");
  if (a.password) {
    const email = `${a.uid}@accounts.invalid`;
    try {
      await fbAuth.getUser(a.uid);
      await fbAuth.updateUser(a.uid, { email, password: a.password, disabled: false });
    } catch {
      await fbAuth.createUser({ uid: a.uid, email, password: a.password });
    }
  }
  await db.doc(`users/${a.accountId}`).set({
    accountId: a.accountId,
    authUid: a.uid,
    accountType: a.accountType,
    scopeCode: a.scopeCode,
    label: a.label,
    status: "active",
    registrationRequestNo: 1,
    credentialControl: null,
    holderRound: 1,
    holderName: a.holderName,
    holderPhone: "213-555-0100",
    openAssignments: 0,
    createdBy: "e2e",
    loginId: a.loginId,
    loginIdVersion: 1,
    loginIdKind: "temporary",
    mailboxHandover: null,
    currentLoginEmailCheckId: null,
  });
  await db.doc(`loginIds/${createHash("sha256").update(a.loginId).digest("hex")}`).set({ accountId: a.accountId, loginId: a.loginId });
  await db.doc(`authAccounts/${a.uid}`).set({
    accountId: a.accountId,
    accountType: a.accountType,
    scopeCode: a.scopeCode,
    status: "active",
    createdFor: "e2e",
    origin: "registration",
    mustChange: false,
    mustChangeUntil: null,
  });
  // The login mail as a verified notify entry (otherwise login stops at 내 정보, 9.13).
  await db.doc(`users/${a.accountId}/notifyEmails/login-mail`).set({
    email: a.loginId,
    status: "verified",
    verifyCodeHash: null,
    verifyExpiresAt: null,
    verifyAttempts: 0,
    addedAt: new Date(),
    verifiedAt: new Date(),
    loginMail: true,
  });
}

/** A callable request as an admin with a fresh TOTP sign-in (admin screens are not driven in the browser: TOTP). */
export function adminRequest<T>(data: T, uid: string) {
  const authTime = Math.floor(Date.now() / 1000) - 5;
  return {
    data,
    auth: { uid, token: { uid, email: `${uid}@accounts.invalid`, auth_time: authTime, firebase: { sign_in_provider: "password", sign_in_second_factor: "totp" } } },
    rawRequest: { headers: { "x-forwarded-for": "127.0.0.1" }, ip: "127.0.0.1" },
    acceptsStreaming: false,
  };
}
