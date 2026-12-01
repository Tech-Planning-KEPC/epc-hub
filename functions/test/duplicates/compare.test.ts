// getDuplicateComparison (design 8.2 [나란히 비교] checks 1-5, 서명 URL, 감사 기록; 14장 본인 중복 확인·나란히 비교).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auditCtl = vi.hoisted(() => ({ fail: false }));
vi.mock("../../src/lib/audit", async (orig) => {
  const real = (await orig()) as typeof import("../../src/lib/audit");
  return {
    ...real,
    writeAudit: (tx: any, e: any) => {
      if (auditCtl.fail) return Promise.reject(new Error("audit write failed"));
      return real.writeAudit(tx, e);
    },
  };
});

import { logger } from "firebase-functions/v2";
import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { duplicatesHandlers as H } from "../../src/duplicates/handlers";
import { as, seedOrg } from "../claims/fixtures";
import { upload } from "./fixtures";

let u: Awaited<ReturnType<typeof seedOrg>>;
const ME = "me@example.com";

beforeEach(async () => {
  await resetEmulators();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  auditCtl.fail = false;
  u = await seedOrg();
});
afterEach(() => vi.restoreAllMocks());

const entry = (receiptId: string, fileIds: string[], over: Record<string, unknown> = {}) => ({
  receiptId,
  receiptDate: "2026-10-01",
  merchant: "Costco",
  noMerchant: false,
  merchantKey: "costco",
  receiptAmountCents: 5000,
  fileIds,
  allocations: [{ itemCode: "10.201", itemName: "다과", description: "다과", amountCents: 5000 }],
  claimedCents: 5000,
  partialReason: null,
  duplicateException: { reason: "나머지 금액을 다른 부서에 청구합니다" },
  ...over,
});

async function fileDoc(claimId: string, fileId: string) {
  const path = `claims/${claimId}/files/${fileId}/l_x/receipt.jpg`;
  const { generation } = await upload(path, Buffer.from(`jpeg-${claimId}-${fileId}`));
  await db.doc(`claims/${claimId}/files/${fileId}`).set({
    fileId,
    path,
    generation,
    fileName: "receipt.jpg",
    contentType: "image/jpeg",
    sizeBytes: 10,
    pages: 1,
    originalSha256: `${claimId}${fileId}`,
    storedSha256: "x",
    fingerprints: [],
    thumbnailPath: null,
    addedInRound: 1,
    uploadedAt: Timestamp.now(),
  });
  return generation;
}

const base = (over: Record<string, unknown>) => ({
  draftId: "d_x",
  round: 1,
  totalCents: 5000,
  duplicateWarnings: [],
  restoreNo: 0,
  duplicateScan: null,
  claimant: { nameKo: "홍길동", nameEn: "HONG", email: ME, delivery: "pickup" },
  payee: null,
  effectivePayee: { nameEn: "HONG", delivery: "pickup" },
  claimantEmailKey: ME,
  usedItemCodes: [],
  approvals: { dept: null, chair: null, finance: null },
  rejection: null,
  cancelled: null,
  paymentId: null,
  linkVersion: 1,
  submitterUid: "anon",
  submittedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 5, 18)),
  firstSubmittedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 5, 18)),
  updatedAt: Timestamp.now(),
  ...over,
});

/**
 * prev P: 시설관리위원회/시설부 (another committee), check_pending, claimed 5000 now (4000 when the ref was taken).
 * current C: 전도위원회/훈련지원부 round 1 at dept stage (training-support assignee, evangelism-chair viewer).
 */
async function scenario(refOver: Record<string, unknown> = {}) {
  const gP = await fileDoc("P", "fP");
  await fileDoc("C", "fC");
  await db.doc("claims/P").set(
    base({ claimNo: "2026-0012", status: "check_pending", committeeCode: "20", committeeName: "시설관리위원회", departmentCode: "20.1", departmentName: "시설부", entries: [entry("rP", ["fP"])], currentAssigneeIds: [], viewerIds: ["facility", "facility-chair"], assignee: null }),
  );
  await db.doc("claims/C").set(
    base({
      claimNo: "2026-0042",
      status: "dept_review",
      committeeCode: "10",
      committeeName: "전도위원회",
      departmentCode: "10.2",
      departmentName: "훈련지원부",
      entries: [entry("rC", ["fC"], { claimedCents: 3000, partialReason: "일부" })],
      currentAssigneeIds: ["training-support"],
      viewerIds: ["training-support", "evangelism-chair"],
      assignee: { stage: "dept", accountId: "training-support", role: null, via: "normal", redirectedFrom: null, since: Timestamp.now() },
      duplicateWarnings: [{ receiptId: "rC", kind: "own_strong", reason: "나머지 금액을 다른 부서에 청구합니다", prevClaimNo: "2026-0012", prevSubmittedAt: Timestamp.now() }],
    }),
  );
  await db.doc("claims/C/duplicateRefs/1").set({
    claimId: "C",
    round: 1,
    claimantEmailKey: ME,
    status: "done",
    receipts: {
      rC: {
        partial: false,
        unchecked: false,
        refs: [{ strength: "strong", prevClaimId: "P", prevRound: 1, prevReceiptId: "rP", prevFileIds: ["fP"], prevFileGenerations: [gP], prevClaimedCents: 4000, ...refOver }],
      },
    },
    createdAt: Timestamp.now(),
  });
  return { gP };
}

const req = (uid: string, over: Record<string, unknown> = {}) => as(uid, { claimId: "C", round: 1, receiptId: "rC", ...over });

async function errReason(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return e?.details?.reason ?? e?.message;
  }
  return "no_error";
}

describe("getDuplicateComparison", () => {
  it("dept approver of another committee sees both receipts, the previous claim's info and both claimed amounts; audit first", async () => {
    await scenario();
    const res: any = await H.getDuplicateComparison(req(u.training));
    expect(res.available).toBe(true);
    expect(res.current).toMatchObject({ claimNo: "2026-0042", receiptDate: "2026-10-01", merchant: "Costco", receiptAmountCents: 5000, claimedCents: 3000 });
    expect(res.current.files).toHaveLength(1);
    expect(res.previous).toMatchObject({
      claimNo: "2026-0012",
      committeeName: "시설관리위원회",
      departmentName: "시설부",
      progress: "check_pending",
      claimedCents: 5000,
      claimedCentsAtRef: 4000,
      receiptAmountCents: 5000,
    });
    expect(res.previous.files[0].url).toMatch(/^http/);
    // Contact / address / other receipts / total of the previous claim are not returned.
    expect(JSON.stringify(res)).not.toMatch(/HONG|totalCents|claimant|address/);

    const audits = (await db.collection("auditLogs").where("action", "==", "duplicate_compare_issued").get()).docs.map((d) => d.data());
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: { accountId: "training-support" }, details: { claimId: "C", round: 1, receiptId: "rC", prevClaimId: "P" } });
    expect(JSON.stringify(audits[0])).not.toContain("http");
  });

  it("chair (viewer) and finance can compare; an approver who cannot view the round cannot", async () => {
    await scenario();
    expect(((await H.getDuplicateComparison(req(u.evChair))) as any).available).toBe(true);
    expect(((await H.getDuplicateComparison(req(u.finance))) as any).available).toBe(true);
    expect(await errReason(H.getDuplicateComparison(req(u.facility)))).toBe("not_viewer");
    expect(await errReason(H.getDuplicateComparison(req(u.training, { receiptId: "nope" })))).toBe("receipt_not_in_round");
  });

  it("reassigned / redirected assignee (in currentAssigneeIds only) can compare (viewableRounds)", async () => {
    await scenario();
    await db.doc("claims/C").update({ currentAssigneeIds: ["literature"], viewerIds: ["training-support", "evangelism-chair"] });
    expect(((await H.getDuplicateComparison(req(u.literature))) as any).available).toBe(true);
  });

  it("past-round viewer: compares the round they saw, not the current one", async () => {
    await scenario();
    // Resubmitted into 20.1: round 1 snapshot keeps the old viewers; round 2 is facility's.
    const c = (await db.doc("claims/C").get()).data()!;
    await db.doc("claims/C/rounds/1").set({ round: 1, entries: c.entries, departmentCode: "10.2", committeeCode: "10", totalCents: 5000, viewerIds: ["training-support", "evangelism-chair"], rejection: null });
    await db.doc("claims/C").update({ round: 2, departmentCode: "20.1", currentAssigneeIds: ["facility"], viewerIds: ["facility", "facility-chair"] });
    expect(((await H.getDuplicateComparison(req(u.training))) as any).available).toBe(true);
    expect(await errReason(H.getDuplicateComparison(req(u.training, { round: 2 })))).toBe("not_viewer");
    // Round 2 has no refs of its own: refs are fixed to the round they were recorded for.
    expect(await H.getDuplicateComparison(req(u.facility, { round: 2 }))).toMatchObject({ available: false, reason: "no_strong_ref" });
  });

  it("weak refs never compare", async () => {
    await scenario({ strength: "weak" });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "no_strong_ref" });
    expect(await db.collection("auditLogs").get()).toHaveProperty("size", 0);
  });

  it("different claimant email key => no comparison", async () => {
    await scenario();
    await db.doc("claims/P").update({ claimantEmailKey: "other@example.com" });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "not_same_claimant" });
  });

  it("previous claim cancelled, receipt removed, file replaced or new generation, values changed, deleted => no comparison", async () => {
    const { gP } = await scenario();
    const reset = () => db.doc("claims/P").update({ status: "check_pending", entries: [entry("rP", ["fP"])] });

    await db.doc("claims/P").update({ status: "cancelled" });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "previous_cancelled" });
    await reset();

    await db.doc("claims/P").update({ entries: [entry("rOther", ["fP"])] });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "previous_receipt_removed" });
    await reset();

    await db.doc("claims/P").update({ entries: [entry("rP", ["fP2"])] });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "previous_files_changed" });
    await reset();

    await db.doc("claims/P/files/fP").update({ generation: String(Number(gP) + 1) });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "previous_files_changed" });
    await db.doc("claims/P/files/fP").update({ generation: gP });

    await db.doc("claims/P").update({ entries: [entry("rP", ["fP"], { merchant: "Target", merchantKey: "target" })] });
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "no_longer_matching" });
    await reset();

    await db.doc("claims/P").delete();
    expect(await H.getDuplicateComparison(req(u.training))).toMatchObject({ available: false, reason: "previous_missing" });
    expect((await db.collection("auditLogs").get()).size).toBe(0);
  });

  it("an approver suspended while the request runs is refused (login link re-check)", async () => {
    await scenario();
    await db.doc("users/training-support").update({ status: "suspended" });
    expect(await errReason(H.getDuplicateComparison(req(u.training)))).toBe("login_not_active");
    expect((await db.collection("auditLogs").get()).size).toBe(0);
  });

  it("audit write failure => no URL is issued", async () => {
    await scenario();
    auditCtl.fail = true;
    await expect(H.getDuplicateComparison(req(u.training))).rejects.toThrow("audit write failed");
  });

  it("signed URLs never reach the function log", async () => {
    await scenario();
    const seen: string[] = [];
    const grab = (...a: unknown[]) => void seen.push(JSON.stringify(a));
    for (const k of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, k).mockImplementation(grab);
    for (const k of ["log", "info", "warn", "error", "debug", "write"] as const) vi.spyOn(logger, k as any).mockImplementation(grab as any);
    const res: any = await H.getDuplicateComparison(req(u.training));
    const urls = [...res.current.files, ...res.previous.files].map((f: any) => f.url);
    expect(urls.length).toBe(2);
    for (const url of urls) expect(seen.join("\n")).not.toContain(url);
  });
});
