// Test helpers for emulator-backed function tests.
// Run tests via:  scripts/emu-test.sh <slot> npm test -w functions -- <file filter>
// Callables are tested by calling `handler(req)` from defineCallable with a fake CallableRequest.
import type { CallableRequest } from "firebase-functions/v2/https";
import { db, auth } from "../src/lib/firebase";
import { loginEmailFor } from "../src/lib/session";
import type { AccountType } from "../src/shared/constants";

export function assertEmulator() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("Run function tests through scripts/emu-test.sh <slot> ... (emulators required)");
  }
}

/** Delete all Firestore data and Auth users in the emulator project. */
export async function resetEmulators() {
  assertEmulator();
  const project = process.env.GCLOUD_PROJECT;
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${project}/databases/(default)/documents`, {
    method: "DELETE",
  });
  await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/${project}/accounts`, {
    method: "DELETE",
  });
}

type Token = Record<string, any>;

export function fakeRequest<T = unknown>(data: T, authData?: { uid: string; token: Token } | null, ip = "203.0.113.7"): CallableRequest<T> {
  return {
    data,
    auth: authData ?? undefined,
    rawRequest: { headers: { "x-forwarded-for": ip }, ip } as any,
    acceptsStreaming: false,
  } as unknown as CallableRequest<T>;
}

/** Token claims for a position-account password session. */
export function staffToken(uid: string, opts: { totp?: boolean; authTimeSec?: number; email?: string } = {}) {
  const authTime = opts.authTimeSec ?? Math.floor(Date.now() / 1000) - 10;
  return {
    uid,
    token: {
      uid,
      email: opts.email ?? loginEmailFor(uid),
      auth_time: authTime,
      firebase: { sign_in_provider: "password", ...(opts.totp ? { sign_in_second_factor: "totp" } : {}) },
    },
  };
}

export function anonToken(uid: string) {
  return { uid, token: { uid, auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "anonymous" } } };
}

/**
 * Seed an active position account with a linked login (users + authAccounts). Returns the auth uid.
 * Does not create a real Auth user unless `createAuthUser` is set.
 */
export async function seedActiveAccount(
  accountId: string,
  accountType: AccountType,
  scopeCode: string | null,
  opts: { holderName?: string; createAuthUser?: boolean; uid?: string } = {},
) {
  const uid = opts.uid ?? `uid-${accountId}`;
  if (opts.createAuthUser) {
    await auth.createUser({ uid, email: loginEmailFor(uid), password: "test-password-123" });
  }
  await db.doc(`users/${accountId}`).set({
    accountId,
    authUid: uid,
    accountType,
    scopeCode,
    label: accountId,
    status: "active",
    registrationRequestNo: 1,
    credentialControl: null,
    holderRound: 1,
    holderName: opts.holderName ?? `${accountId} holder`,
    holderPhone: null,
    openAssignments: 0,
    initialLoginUntil: null,
    initialLoginFailures: 0,
  });
  await db.doc(`authAccounts/${uid}`).set({ accountId, accountType, scopeCode, status: "active", createdFor: "test" });
  return uid;
}

export async function addVerifiedNotifyEmail(accountId: string, email: string) {
  await db.collection(`users/${accountId}/notifyEmails`).add({
    email,
    status: "verified",
    verifyCodeHash: null,
    verifyExpiresAt: null,
  });
}
