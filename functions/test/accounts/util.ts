// Test utilities for the accounts module (emulator-backed).
import { db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import type { OneTimeLinkSpec } from "../../src/shared/mailTypes";
import type { AccountType } from "../../src/shared/constants";
import { newAccountDoc } from "../../src/accounts/contract";
import { fakeRequest, staffToken, anonToken } from "../helpers";

export async function seedUnregistered(accountId: string, accountType: AccountType, scopeCode: string | null, extra: Record<string, unknown> = {}) {
  await db.doc(`users/${accountId}`).set({
    ...newAccountDoc({ accountId, accountType, scopeCode, label: `${accountId} label` }, 14, "test"),
    createdAt: Timestamp.now(),
    ...extra,
  });
}

export async function seedOrg(committee: { code: string; chairId: string }, depts: { code: string; leaderId: string; name?: string }[] = []) {
  await db.doc(`committees/${committee.code}`).set({ code: committee.code, name: `위원회${committee.code}`, chairId: committee.chairId, active: true, claimable: true });
  for (const d of depts) {
    await db.doc(`departments/${d.code}`).set({
      code: d.code,
      committeeCode: committee.code,
      name: d.name ?? `부서${d.code}`,
      leaderId: d.leaderId,
      active: true,
      claimable: true,
      redirectVersion: 0,
      redirect: null,
    });
  }
}

export async function mailsOfType(type: string) {
  const snap = await db.collection("mailEvents").where("type", "==", type).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}

/** Latest mail event of a type (by createdAt). */
export async function lastMail(type: string) {
  const all = await mailsOfType(type);
  all.sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0));
  return all[all.length - 1];
}

/** What the mail module does at send time with data.link (shared/mailTypes.ts header). */
export function signLink(link: OneTimeLinkSpec) {
  return signToken({ p: link.purpose, exp: expIn(link.ttlDays), ...link.payload });
}

export const staffReq = <T>(data: T, uid: string, opts: Parameters<typeof staffToken>[1] = {}) => fakeRequest(data, staffToken(uid, opts));
export const anonReq = <T>(data: T, uid = "anon-1") => fakeRequest(data, anonToken(uid));
export const noAuthReq = <T>(data: T, ip?: string) => fakeRequest(data, null, ip);

export async function user(accountId: string) {
  return (await db.doc(`users/${accountId}`).get()).data() as any;
}

export async function authAccount(uid: string) {
  return (await db.doc(`authAccounts/${uid}`).get()).data() as any;
}

export async function expectReason(p: Promise<unknown>, reason: string) {
  try {
    await p;
  } catch (e) {
    const got = (e as any)?.details?.reason ?? (e as any)?.message;
    if (got !== reason) throw new Error(`expected reason ${reason}, got ${got}`);
    return;
  }
  throw new Error(`expected rejection with ${reason}, but it resolved`);
}

let n = 0;
export const rid = () => `req-${Date.now().toString(36)}-${(n++).toString(36)}-abcdef`;
