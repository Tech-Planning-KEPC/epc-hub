// Seed helpers for payments tests.
import { db, Timestamp } from "../../src/lib/firebase";
import { fakeRequest, seedActiveAccount, staffToken } from "../helpers";
import type { MailingAddress } from "../../src/shared/types";

export const ADDR: MailingAddress = { line1: "123 Main St", city: "San Jose", state: "CA", zip: "95112" };

export interface ClaimSeed {
  email?: string;
  payee?: string;
  delivery?: "pickup" | "mail";
  address?: MailingAddress | null;
  totalCents?: number;
  status?: string;
  round?: number;
}

let seq = 0;

export async function seedClaim(id: string, o: ClaimSeed = {}) {
  seq++;
  const total = o.totalCents ?? 12000;
  const delivery = o.delivery ?? "pickup";
  const email = o.email ?? "hong@example.com";
  await db.doc(`claims/${id}`).set({
    claimNo: `2026-${String(seq).padStart(4, "0")}`,
    draftId: `draft-${id}`,
    status: o.status ?? "check_pending",
    round: o.round ?? 1,
    committeeCode: "10",
    committeeName: "전도위원회",
    departmentCode: "10.1",
    departmentName: "새생명전도부",
    entries: [
      {
        receiptId: "r1",
        receiptDate: "2026-11-15",
        merchant: "=Costco",
        merchantKey: "costco",
        receiptAmountCents: total,
        fileIds: ["f1"],
        allocations: [
          { itemCode: "10.102", itemName: "VIP 집회", description: "다과", amountCents: total - 100 },
          { itemCode: "10.103", itemName: "전도지", description: "+인쇄", amountCents: 100 },
        ],
        claimedCents: total,
        partialReason: null,
        duplicateException: null,
      },
    ],
    totalCents: total,
    duplicateWarnings: [],
    restoreNo: 0,
    duplicateScan: null,
    claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", email, delivery },
    payee: o.payee ? { nameEn: o.payee } : null,
    effectivePayee: { nameEn: o.payee ?? "GILDONG HONG", delivery },
    claimantEmailKey: email.toLowerCase(),
    usedItemCodes: ["10.102"],
    assignee: { stage: "finance", accountId: null, role: "finance", via: "normal", redirectedFrom: null, since: Timestamp.now() },
    currentAssigneeIds: [],
    viewerIds: ["new-life-evangelism", "evangelism-chair"],
    approvals: { dept: null, chair: null, finance: null },
    rejection: null,
    cancelled: null,
    paymentId: null,
    linkVersion: 1,
    submitterUid: "anon",
    submittedAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
  await db.doc(`claims/${id}/private/contact`).set({
    claimantPhone: "+14085551234",
    claimantAddress: delivery === "mail" ? (o.address ?? ADDR) : null,
    payeeAddress: null,
    effectiveAddress: delivery === "mail" ? (o.address === undefined ? ADDR : o.address) : null,
  });
}

export async function seedFinance(openWork = 10) {
  const uid = await seedActiveAccount("finance", "finance", null, { holderName: "김재정" });
  await db.doc("roles/finance").set({ activeAccounts: 1, openWork });
  return { uid, req: <T>(data: T, opts: { authTimeSec?: number } = {}) => fakeRequest(data, staffToken(uid, opts)) };
}

export async function mailEvents(type: string) {
  const s = await db.collection("mailEvents").where("type", "==", type).get();
  return s.docs.map((d) => ({ id: d.id, ...d.data() }) as any);
}

let keyNo = 0;
export const newKey = () => `test-key-${Date.now()}-${++keyNo}`;
