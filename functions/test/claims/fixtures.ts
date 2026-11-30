// Fixtures for workflow tests: a small organization and claims created through prepareDeptAssignment.
import { db, Timestamp } from "../../src/lib/firebase";
import { prepareDeptAssignment } from "../../src/claims/routing";
import { fakeRequest, seedActiveAccount, staffToken } from "../helpers";
import type { AccountType } from "../../src/shared/constants";

export async function seedUnregistered(accountId: string, accountType: AccountType, scopeCode: string | null) {
  await db.doc(`users/${accountId}`).set({
    accountId,
    authUid: null,
    accountType,
    scopeCode,
    label: accountId,
    status: "unregistered",
    registrationRequestNo: 0,
    credentialControl: null,
    holderRound: 1,
    holderName: null,
    holderPhone: null,
    openAssignments: 0,
    initialLoginUntil: null,
    initialLoginFailures: 0,
  });
}

const committee = (code: string, name: string, chairId: string) => ({
  code,
  name,
  slug: chairId.replace(/-chair$/, ""),
  sortOrder: Number(code),
  claimable: true,
  active: true,
  chairId,
});
const department = (code: string, name: string, leaderId: string) => ({
  code,
  committeeCode: code.split(".")[0],
  name,
  slug: leaderId,
  sortOrder: Number(code.split(".")[1]),
  claimable: true,
  active: true,
  leaderId,
  redirectVersion: 0,
  redirect: null,
});

/**
 * 10 전도위원회: 10.1 새생명전도부 (leader unregistered), 10.2 훈련지원부, 10.3 문서전도부 (active)
 * 20 시설관리위원회: 20.1 시설부 (active)
 * 15 비전청년위원회: 15.1 청년부 (leader unregistered, only department)
 */
export async function seedOrg() {
  await Promise.all([
    db.doc("committees/10").set(committee("10", "전도위원회", "evangelism-chair")),
    db.doc("committees/20").set(committee("20", "시설관리위원회", "facility-chair")),
    db.doc("committees/15").set(committee("15", "비전청년위원회", "vision-chair")),
    db.doc("departments/10.1").set(department("10.1", "새생명전도부", "new-life-evangelism")),
    db.doc("departments/10.2").set(department("10.2", "훈련지원부", "training-support")),
    db.doc("departments/10.3").set(department("10.3", "문서전도부", "literature")),
    db.doc("departments/20.1").set(department("20.1", "시설부", "facility")),
    db.doc("departments/15.1").set(department("15.1", "청년부", "youth")),
    db.doc("roles/finance").set({ activeAccounts: 1, openWork: 0 }),
  ]);
  await seedUnregistered("new-life-evangelism", "dept", "10.1");
  await seedUnregistered("youth", "dept", "15.1");
  const uids = {
    training: await seedActiveAccount("training-support", "dept", "10.2", { holderName: "김훈련" }),
    literature: await seedActiveAccount("literature", "dept", "10.3", { holderName: "박문서" }),
    facility: await seedActiveAccount("facility", "dept", "20.1", { holderName: "이시설" }),
    evChair: await seedActiveAccount("evangelism-chair", "chair", "10", { holderName: "최위원장" }),
    facChair: await seedActiveAccount("facility-chair", "chair", "20", { holderName: "정위원장" }),
    visionChair: await seedActiveAccount("vision-chair", "chair", "15", { holderName: "한위원장" }),
    finance: await seedActiveAccount("finance", "finance", null, { holderName: "재정담당" }),
    admin: await seedActiveAccount("admin", "admin", null, { holderName: "관리자" }),
  };
  return uids;
}

export const as = (uid: string, data: unknown, opts: { totp?: boolean } = {}) => fakeRequest(data, staffToken(uid, opts));
export const asAdmin = (uid: string, data: unknown) => fakeRequest(data, staffToken(uid, { totp: true }));

let seq = 0;
/** Create a claim the way submitClaim does: assignment through the routing contract in one transaction. */
export async function makeClaim(deptCode: string, opts: { id?: string; entries?: any[] } = {}) {
  const id = opts.id ?? `claim-${++seq}-${Date.now()}`;
  const committeeCode = deptCode.split(".")[0];
  const entries = opts.entries ?? [
    {
      receiptId: "r1",
      receiptDate: "2026-11-15",
      merchant: "Costco",
      merchantKey: "costco",
      receiptAmountCents: 12000,
      fileIds: ["f1"],
      allocations: [{ itemCode: `${deptCode}01`, itemName: "다과", description: "다과", amountCents: 12000 }],
      claimedCents: 12000,
      partialReason: null,
      duplicateException: null,
    },
  ];
  await db.runTransaction(async (tx) => {
    const prep = await prepareDeptAssignment(tx, { committeeCode, departmentCode: deptCode });
    if (!prep.departmentOk) throw new Error("department_closed");
    const r = prep.commit(tx, {
      claimId: id,
      claimNo: `2026-${seq}`,
      round: 1,
      isResubmit: false,
      committeeName: "위원회",
      departmentName: "부서",
      totalCents: 12000,
      claimantName: "홍길동",
    });
    tx.set(db.doc(`claims/${id}`), {
      claimNo: `2026-${seq}`,
      draftId: `draft-${id}`,
      status: "dept_review",
      round: 1,
      committeeCode,
      committeeName: "위원회",
      departmentCode: deptCode,
      departmentName: "부서",
      entries,
      totalCents: 12000,
      duplicateWarnings: [],
      restoreNo: 0,
      duplicateScan: null,
      claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", email: "hong@example.com", delivery: "pickup" },
      payee: null,
      effectivePayee: { nameEn: "GILDONG HONG", delivery: "pickup" },
      claimantEmailKey: "hong@example.com",
      usedItemCodes: [],
      ...r,
      approvals: { dept: null, chair: null, finance: null },
      rejection: null,
      cancelled: null,
      paymentId: null,
      linkVersion: 1,
      submitterUid: "anon",
      submittedAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  });
  return id;
}

export const getClaim = async (id: string) => (await db.doc(`claims/${id}`).get()).data() as any;
export const openOf = async (accountId: string) => ((await db.doc(`users/${accountId}`).get()).data() as any).openAssignments;
export const openWork = async () => ((await db.doc("roles/finance").get()).data() as any).openWork;
export async function mailEventsOf(type: string) {
  const snap = await db.collection("mailEvents").where("type", "==", type).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}
export async function eventsOf(claimId: string) {
  const snap = await db.collection(`claims/${claimId}/events`).get();
  return snap.docs.map((d) => d.data() as any);
}

/** Assert a callable rejects with a given reason code. */
export async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e?.details?.reason ?? e?.message ?? String(e);
  }
  return "ok";
}
