// Workflow + duplicates integration (design 6 table finance_review row, 6.8). No mocks: real reservations
// (duplicates/reserve.ts), the real scan job (processScanJob) and the real finance confirmation callables.
import { beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { normalizeMerchant } from "../../src/shared/merchant";
import { prepareDeptAssignment } from "../../src/claims/routing";
import { approveClaimDef } from "../../src/claims/approve";
import { enqueueDuplicateScan, prepareReservations, type ReceiptForReservation } from "../../src/duplicates/reserve";
import { processScanJob } from "../../src/duplicates/scan";
import { duplicatesHandlers as H } from "../../src/duplicates/handlers";
import type { ReceiptEntry } from "../../src/shared/types";
import { resetEmulators } from "../helpers";
import { as, getClaim, reason, seedOrg } from "./fixtures";

const approve = approveClaimDef.handler;
const EXC = "같은 날 같은 매장에서 두 번 결제한 다른 거래입니다";

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
});

/** Deterministic receipt-like JPEG (8x8 cells of grey scaled up), different per seed. */
async function image(seed: number) {
  const w = 64, h = 64;
  const raw = Buffer.alloc(w * h * 3);
  let x = seed * 9301 + 49297;
  const cells: number[] = [];
  for (let i = 0; i < 64; i++) {
    x = (x * 9301 + 49297) % 233280;
    cells.push(Math.floor((x / 233280) * 255));
  }
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    const v = cells[Math.floor(py / 8) * 8 + Math.floor(px / 8)];
    raw.set([v, v, v], (py * w + px) * 3);
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).resize(400, 600).jpeg({ quality: 85 }).toBuffer();
}

async function upload(path: string, buf: Buffer) {
  for (let attempt = 1; ; attempt++) {
    try {
      const f = bucket().file(path);
      await f.save(buf, { contentType: "image/jpeg", resumable: false });
      const [meta] = await f.getMetadata();
      return String(meta.generation);
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
}

interface Rc {
  receiptId: string;
  date: string;
  amountCents: number;
  merchant: string;
  imageSeed: number;
  exception?: string;
}

/**
 * Submit the way claimant submitClaim does (one transaction: prepareReservations + prepareDeptAssignment, then
 * writes with duplicateScan pending; enqueueDuplicateScan after commit). Files are real Storage objects.
 */
async function submit(claimId: string, deptCode: string, receipts: Rc[]) {
  const committeeCode = deptCode.split(".")[0];
  const files: { fileId: string; receiptId: string; sha: string; generation: string; path: string; size: number }[] = [];
  for (const r of receipts) {
    const buf = await image(r.imageSeed);
    const fileId = `${r.receiptId}-f1`;
    const path = `claims/${claimId}/files/${fileId}/lock1`;
    const generation = await upload(path, buf);
    files.push({ fileId, receiptId: r.receiptId, sha: createHash("sha256").update(buf).digest("hex"), generation, path, size: buf.length });
  }
  const forReservation: ReceiptForReservation[] = receipts.map((r) => ({
    receiptId: r.receiptId,
    receiptDate: r.date,
    merchantKey: normalizeMerchant(r.merchant),
    receiptAmountCents: r.amountCents,
    files: files.filter((f) => f.receiptId === r.receiptId).map((f) => ({ fileId: f.fileId, originalSha256: f.sha })),
    exceptionReason: r.exception ?? null,
  }));
  const entries: ReceiptEntry[] = receipts.map((r) => ({
    receiptId: r.receiptId,
    receiptDate: r.date,
    merchant: r.merchant,
    noMerchant: false,
    merchantKey: normalizeMerchant(r.merchant),
    receiptAmountCents: r.amountCents,
    fileIds: files.filter((f) => f.receiptId === r.receiptId).map((f) => f.fileId),
    allocations: [{ itemCode: `${deptCode}01`, itemName: "다과", description: "다과", amountCents: r.amountCents }],
    claimedCents: r.amountCents,
    partialReason: null,
    duplicateException: r.exception ? { reason: r.exception } : null,
  }));
  const totalCents = receipts.reduce((a, r) => a + r.amountCents, 0);

  const out = await db.runTransaction(async (tx) => {
    const reservations = await prepareReservations(tx, { claimId, round: 1, receipts: forReservation, mode: "submit" });
    const routing = await prepareDeptAssignment(tx, { committeeCode, departmentCode: deptCode });
    if (!routing.departmentOk) throw new Error("department_closed");
    if (!reservations.ok) return { ok: false as const, conflicts: reservations.conflicts };
    const now = Timestamp.now();
    reservations.commit(tx);
    const routed = routing.commit(tx, {
      claimId,
      claimNo: `2026-${claimId}`,
      round: 1,
      isResubmit: false,
      committeeName: "전도위원회",
      departmentName: "부서",
      totalCents,
      claimantName: "홍길동",
    });
    for (const f of files) {
      tx.set(db.doc(`claims/${claimId}/files/${f.fileId}`), {
        fileId: f.fileId,
        path: f.path,
        generation: f.generation,
        fileName: `${f.fileId}.jpg`,
        contentType: "image/jpeg",
        sizeBytes: f.size,
        pages: 1,
        originalSha256: f.sha,
        storedSha256: f.sha,
        fingerprints: [],
        thumbnailPath: null,
        addedInRound: 1,
        uploadedAt: now,
      });
    }
    tx.set(db.doc(`claims/${claimId}`), {
      claimNo: `2026-${claimId}`,
      draftId: `draft-${claimId}`,
      status: "dept_review",
      round: 1,
      committeeCode,
      committeeName: "전도위원회",
      departmentCode: deptCode,
      departmentName: "부서",
      entries,
      totalCents,
      duplicateWarnings: reservations.warnings,
      restoreNo: 0,
      duplicateScan: { round: 1, status: "pending", at: now },
      claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", email: "hong@example.com", delivery: "pickup" },
      payee: null,
      effectivePayee: { nameEn: "GILDONG HONG", delivery: "pickup" },
      claimantEmailKey: "hong@example.com",
      usedItemCodes: [],
      ...routed,
      approvals: { dept: null, chair: null, finance: null },
      rejection: null,
      cancelled: null,
      paymentId: null,
      linkVersion: 1,
      submitterUid: "anon",
      submittedAt: now,
      firstSubmittedAt: now,
      updatedAt: now,
    });
    return { ok: true as const };
  });
  if (out.ok) await enqueueDuplicateScan(claimId, 1);
  return out;
}

async function toFinanceStage(claimId: string, leaderUid: string) {
  await approve(as(leaderUid, { claimId, stage: "dept" }));
  await approve(as(u.evChair, { claimId, stage: "chair" }));
  expect((await getClaim(claimId)).status).toBe("finance_review");
}

const financeReq = (data: unknown) => as(u.finance, data);

describe("finance approval with the real duplicates module", () => {
  it("refuses while the scan is pending and allows it after the scan job completes", async () => {
    const r1: Rc = { receiptId: "r1", date: "2026-11-15", amountCents: 12000, merchant: "Costco", imageSeed: 1 };
    expect(await submit("A", "10.2", [r1])).toEqual({ ok: true });
    expect((await db.doc("scanJobs/A_1").get()).data()).toMatchObject({ status: "queued" });
    await toFinanceStage("A", u.training);

    expect(await reason(approve(financeReq({ claimId: "A", stage: "finance", round: 1 })))).toBe("scan_pending");
    expect((await getClaim("A")).status).toBe("finance_review");

    await processScanJob("A_1");
    expect((await db.doc("scanJobs/A_1").get()).data()).toMatchObject({ status: "done" });
    expect((await getClaim("A")).duplicateScan).toMatchObject({ round: 1, status: "done" });

    await expect(approve(financeReq({ claimId: "A", stage: "finance", round: 1 }))).resolves.toMatchObject({ status: "check_pending" });
    const c = await getClaim("A");
    expect(c.status).toBe("check_pending");
    expect(c.approvals.finance).toMatchObject({ accountId: "finance" });
  });

  it("an exception receipt needs [중복 아님 확인] from the full candidate snapshot before finance approval", async () => {
    const base: Rc = { receiptId: "r1", date: "2026-11-15", amountCents: 12000, merchant: "Costco", imageSeed: 1 };
    expect(await submit("A", "10.2", [base])).toEqual({ ok: true });
    await processScanJob("A_1");

    // Same date+amount+merchant in another claim: refused without an exception reason (6.8 ②).
    const same: Rc = { receiptId: "r1", date: "2026-11-15", amountCents: 12000, merchant: "COSTCO #123", imageSeed: 3 };
    expect(await submit("B", "10.3", [same])).toEqual({ ok: false, conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    expect(await submit("B", "10.3", [{ ...same, exception: EXC }])).toEqual({ ok: true });
    expect((await getClaim("B")).duplicateWarnings).toEqual([{ receiptId: "r1", kind: "override", reason: EXC }]);

    await toFinanceStage("B", u.literature);
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance" })))).toBe("scan_pending");
    await processScanJob("B_1");
    expect((await getClaim("B")).duplicateScan.status).toBe("done");
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance" })))).toBe("duplicate_unconfirmed");

    // Finance reads every member page; the snapshot comes only with the last page.
    const overview = (await H.getDuplicateCandidates(financeReq({ claimId: "B" }))) as any;
    expect(overview.receipts.map((r: any) => [r.receiptId, r.memberCount])).toEqual([["r1", 1]]);
    let page = (await H.getDuplicateCandidates(financeReq({ claimId: "B", receiptId: "r1" }))) as any;
    const seen: string[] = page.members.map((m: any) => m.claimId);
    while (page.nextCursor) {
      expect(page.snapshot).toBeNull();
      page = await H.getDuplicateCandidates(financeReq({ claimId: "B", receiptId: "r1", cursor: page.nextCursor }));
      seen.push(...page.members.map((m: any) => m.claimId));
    }
    expect(seen).toEqual(["A"]);
    expect(page.snapshot).toBeTruthy();

    // Still blocked until the confirmation is stored.
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance" })))).toBe("duplicate_unconfirmed");
    await H.confirmNotDuplicate(financeReq({ claimId: "B", snapshot: page.snapshot, memo: "영수증 번호 대조 완료" }));

    await expect(approve(financeReq({ claimId: "B", stage: "finance", round: 1 }))).resolves.toMatchObject({ status: "check_pending" });
    expect((await getClaim("B")).status).toBe("check_pending");
  });

  it("a confirmation goes stale when another claim joins the same date+amount before approval", async () => {
    const base: Rc = { receiptId: "r1", date: "2026-11-15", amountCents: 12000, merchant: "Costco", imageSeed: 1 };
    expect(await submit("A", "10.2", [base])).toEqual({ ok: true });
    expect(await submit("B", "10.3", [{ ...base, imageSeed: 3, exception: EXC }])).toEqual({ ok: true });
    await toFinanceStage("B", u.literature);
    await processScanJob("B_1");
    let page = (await H.getDuplicateCandidates(financeReq({ claimId: "B", receiptId: "r1" }))) as any;
    while (page.nextCursor) page = await H.getDuplicateCandidates(financeReq({ claimId: "B", receiptId: "r1", cursor: page.nextCursor }));
    await H.confirmNotDuplicate(financeReq({ claimId: "B", snapshot: page.snapshot }));

    // A third claim with an exception joins the same key: the stored confirmation no longer matches.
    expect(await submit("C", "20.1", [{ ...base, imageSeed: 5, exception: EXC }])).toEqual({ ok: true });
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance" })))).toBe("duplicate_changed");
    expect((await getClaim("B")).status).toBe("finance_review");
  });
});
