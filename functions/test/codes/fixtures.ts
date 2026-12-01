// Shared fixtures for codes tests. The accounts contract is mocked in each test file with fakeEnsure().
import type { Transaction } from "firebase-admin/firestore";
import { db } from "../../src/lib/firebase";
import { fakeRequest, seedActiveAccount, staffToken } from "../helpers";
import type { PositionAccountSpec } from "../../src/accounts/contract";

/** Stand-in for accounts' prepareEnsurePositionAccount: reads users/{id}, commit creates it `unregistered`. */
export async function fakeEnsure(tx: Transaction, spec: PositionAccountSpec) {
  const ref = db.doc(`users/${spec.accountId}`);
  const snap = await tx.get(ref);
  return {
    exists: snap.exists,
    loginIdConflict: false,
    commit(t: Transaction) {
      if (snap.exists) return;
      t.create(ref, {
        accountId: spec.accountId,
        authUid: null,
        accountType: spec.accountType,
        scopeCode: spec.scopeCode,
        label: spec.label,
        status: "unregistered",
        registrationRequestNo: 0,
        credentialControl: null,
        holderRound: 0,
        holderName: null,
        holderPhone: null,
        openAssignments: 0,
        initialLoginUntil: null,
        initialLoginFailures: 0,
      });
    },
  };
}

export async function adminReq<T>(data: T) {
  const uid = (await db.doc("users/admin").get()).data()?.authUid ?? (await seedActiveAccount("admin", "admin", null));
  return fakeRequest(data, staffToken(uid, { totp: true }));
}

export async function financeReq<T>(data: T) {
  const uid = (await db.doc("users/finance").get()).data()?.authUid ?? (await seedActiveAccount("finance", "finance", null));
  return fakeRequest(data, staffToken(uid));
}

export async function seedCommittee(code: string, slug: string, extra: Record<string, unknown> = {}) {
  await db.doc(`committees/${code}`).set({
    code, name: `위원회 ${code}`, slug, sortOrder: Number(code), claimable: true, active: true, status: "active",
    chairId: `${slug}-chair`, ...extra,
  });
}

export async function seedDepartment(code: string, slug: string, extra: Record<string, unknown> = {}) {
  await db.doc(`departments/${code}`).set({
    code, committeeCode: code.split(".")[0], name: `부서 ${code}`, slug, sortOrder: Number(code.split(".")[1]),
    claimable: true, active: true, status: "active", leaderId: slug, redirectVersion: 0, redirect: null, ...extra,
  });
}

export async function seedItem(code: string, extra: Record<string, unknown> = {}) {
  const dept = code.slice(0, code.indexOf(".") + 2);
  await db.doc(`itemCodes/${code}`).set({
    code, departmentCode: dept, committeeCode: dept.split(".")[0], name: `항목 ${code}`, claimable: true, active: true,
    usedCount: 0, ...extra,
  });
}

export async function seedClaim(id: string, committeeCode: string, departmentCode: string, status: string) {
  await db.doc(`claims/${id}`).set({ committeeCode, departmentCode, status });
}

/** Expect an HttpsError with the given reason. */
export async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e?.details?.reason ?? e?.message ?? "unknown";
  }
  return "no_error";
}
