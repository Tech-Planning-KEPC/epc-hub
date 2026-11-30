// Seed helpers for jobs tests (slot 9).
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { pacificDate } from "../../src/shared/time";
import type { JobCtx } from "../../src/jobs/runner";

export const DAY = 86_400_000;
/** 2026-12-15 08:00 PST — the dailyJobs time. */
export const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);
export const ctxAt = (nowMs = NOW): JobCtx => ({ nowMs, today: pacificDate(new Date(nowMs)) });
export const ago = (days: number, nowMs = NOW) => Timestamp.fromMillis(nowMs - days * DAY);

export async function clearStorage() {
  const [files] = await bucket().getFiles();
  await Promise.all(files.map((f) => f.delete().catch(() => undefined)));
}

export async function mailEvents(type: string) {
  const snap = await db.collection("mailEvents").where("type", "==", type).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}

export interface ClaimSeed {
  status?: string;
  round?: number;
  restoreNo?: number;
  rejectedDaysAgo?: number;
  assignee?: Record<string, unknown> | null;
  currentAssigneeIds?: string[];
  closedAt?: Timestamp | null;
  departmentCode?: string;
  entries?: unknown[];
}

let seq = 0;

export async function seedClaim(id: string, o: ClaimSeed = {}) {
  seq++;
  const status = o.status ?? "rejected";
  await db.doc(`claims/${id}`).set({
    claimNo: `2026-${String(seq).padStart(4, "0")}`,
    draftId: `draft-${id}`,
    status,
    round: o.round ?? 1,
    restoreNo: o.restoreNo ?? 0,
    committeeCode: "10",
    committeeName: "전도위원회",
    departmentCode: o.departmentCode ?? "10.1",
    departmentName: "새생명전도부",
    entries: o.entries ?? [
      {
        receiptId: "r1",
        receiptDate: "2026-11-01",
        merchant: "Costco",
        merchantKey: "costco",
        receiptAmountCents: 12000,
        fileIds: ["f1"],
        allocations: [{ itemCode: "10.102", itemName: "VIP 집회", description: "다과", amountCents: 12000 }],
        claimedCents: 12000,
        partialReason: null,
        duplicateException: null,
      },
    ],
    totalCents: 12000,
    duplicateWarnings: [],
    duplicateScan: null,
    claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", email: "hong@example.com", delivery: "pickup" },
    payee: null,
    effectivePayee: { nameEn: "GILDONG HONG", delivery: "pickup" },
    claimantEmailKey: "hong@example.com",
    usedItemCodes: ["10.102"],
    assignee: o.assignee ?? null,
    currentAssigneeIds: o.currentAssigneeIds ?? [],
    viewerIds: ["new-life-evangelism", "evangelism-chair"],
    approvals: { dept: null, chair: null, finance: null },
    rejection:
      o.rejectedDaysAgo !== undefined
        ? { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "부장", reason: "영수증 확인 필요", at: ago(o.rejectedDaysAgo) }
        : null,
    cancelled: null,
    paymentId: null,
    linkVersion: 1,
    submitterUid: "anon-1",
    submittedAt: ago(100),
    updatedAt: ago(1),
    closedAt: o.closedAt ?? null,
  });
}

/** Reservation docs (6.8) owned by a claim, in the shapes written by duplicates/reserve.ts. */
export async function seedReservations(claimId: string, o: { sha?: string; metaKey?: string; merchantKey?: string } = {}) {
  const sha = o.sha ?? `sha-${claimId}`;
  const metaKey = o.metaKey ?? "2026-11-01_12000";
  const mk = o.merchantKey ?? "m_0123456789abcdef";
  const now = Timestamp.now();
  await db.doc(`receiptReservations/${claimId}`).set({
    claimId,
    status: "active",
    round: 1,
    files: [{ sha, receiptId: "r1", fileId: "f1" }],
    members: [{ metaKey, receiptId: "r1", merchantKey: mk }],
    updatedAt: now,
  });
  await db.doc(`receiptFileHashes/${sha}`).set({ claimId, receiptId: "r1", fileId: "f1", status: "active", round: 1, updatedAt: now });
  await db.doc(`receiptMetaKeys/${metaKey}`).set({ activeCount: 1, merchantCounts: { [mk]: 1 }, version: 1, overflow: false });
  await db.doc(`receiptMetaKeys/${metaKey}/members/${claimId}_r1`).set({
    kind: "meta",
    claimId,
    receiptId: "r1",
    receiptDate: "2026-11-01",
    amountCents: 12000,
    merchantNorm: "costco",
    merchantKey: mk,
    status: "active",
    exception: false,
    round: 1,
    fileIds: ["f1"],
    registeredAt: now,
    releasedAt: null,
  });
  return { sha, metaKey };
}

export async function seedUser(accountId: string, o: { status?: string; holderRound?: number; accountType?: string; initialLoginUntil?: Timestamp | null; failures?: number } = {}) {
  await db.doc(`users/${accountId}`).set({
    accountId,
    authUid: o.status === "active" || o.status === undefined ? `uid-${accountId}` : null,
    accountType: o.accountType ?? "dept",
    scopeCode: "10.1",
    label: accountId,
    status: o.status ?? "active",
    registrationRequestNo: 1,
    credentialControl: null,
    holderRound: o.holderRound ?? 1,
    holderName: "담당자",
    holderPhone: null,
    openAssignments: 0,
    initialLoginUntil: o.initialLoginUntil ?? null,
    initialLoginFailures: o.failures ?? 0,
  });
}
