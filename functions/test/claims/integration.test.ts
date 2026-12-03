// Workflow + duplicates integration (design 6 table finance_review row, 6.8). No mocks: real reservations
// (duplicates/reserve.ts), the real scan job (processScanJob) and the real finance confirmation callables.
import { beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { normalizeMerchant } from "../../src/shared/merchant";
import { prepareDeptAssignment } from "../../src/claims/routing";
import { approveClaimDef, rejectClaimDef } from "../../src/claims/approve";
import { adminReassignDef, adminRejectQueuedDef, adminRestoreCancelledClaimDef } from "../../src/claims/admin";
import { processRedirectMove, processRedirectReturn, setLeaderRedirectDef } from "../../src/claims/redirect";
import { mintClaimToken } from "../../src/claimant/tokens";
import { H as claimant, form, receipt, req, latestCode, upload as uploadClaimFile, verifiedDraft } from "../claimant/util";
import { refs as duplicateRefs } from "../../src/duplicates/keys";
import { enqueueDuplicateScan, prepareReservations, type ReceiptForReservation } from "../../src/duplicates/reserve";
import { processScanJob } from "../../src/duplicates/scan";
import { duplicatesHandlers as H } from "../../src/duplicates/handlers";
import type { ReceiptEntry } from "../../src/shared/types";
import { resetEmulators } from "../helpers";
import { as, asAdmin, getClaim, mailEventsOf, openOf, reason, seedOrg } from "./fixtures";

const approve = approveClaimDef.handler;
const EXC = "같은 날 같은 매장에서 두 번 결제한 다른 거래입니다";

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
  await Promise.all(["10.2", "15.1"].map((departmentCode) => db.doc(`itemCodes/${departmentCode}01`).set({ name: "다과", departmentCode, active: true, claimable: true, usedCount: 0 })));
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
    const fileId = `f_${r.receiptId}_original`;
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
  await approve(as(leaderUid, { claimId, stage: "dept", round: 1 }));
  await approve(as(u.evChair, { claimId, stage: "chair", round: 1 }));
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
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance", round: 1 })))).toBe("scan_pending");
    await processScanJob("B_1");
    expect((await getClaim("B")).duplicateScan.status).toBe("done");
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance", round: 1 })))).toBe("duplicate_unconfirmed");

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
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance", round: 1 })))).toBe("duplicate_unconfirmed");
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
    expect(await reason(approve(financeReq({ claimId: "B", stage: "finance", round: 1 })))).toBe("duplicate_changed");
    expect((await getClaim("B")).status).toBe("finance_review");
  });
});


describe("pre-finance claimant operations with real routing and reservations (Q67)", () => {
  const claimId = "CAS";
  const inputReceipt = { receiptId: "r1", date: "2026-11-15", amountCents: 12000, merchant: "Costco", imageSeed: 51 };
  const staffApproval = (uid: string, stage: "dept" | "chair", round = 1) => approve(as(uid, { claimId, stage, round }));
  const delegate = () => setLeaderRedirectDef.handler(as(u.evChair, { deptCode: "10.2", toDeptCode: "10.3", reason: "부장 출장 중", moveExisting: true }));
  const endDelegation = () => setLeaderRedirectDef.handler(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "출장이 끝났습니다" }));
  const reassign = (fromAccountId: string | null, toAccountId: string, stage: "dept" | "chair", round = 1) =>
    adminReassignDef.handler(asAdmin(u.admin, { claimId, fromAccountId, toAccountId, stage, round, reason: "담당자를 다시 지정합니다" }));

  async function startAction(purpose: "edit" | "cancel", uid = "q67-claimant") {
    const claim = await getClaim(claimId);
    const token = mintClaimToken(claimId, claim, purpose);
    const start = purpose === "edit" ? claimant.startClaimRevision : claimant.startClaimCancel;
    const { draftId } = await start(req({ token }, uid));
    await claimant.sendClaimantEmailCode(req({ draftId }, uid));
    await claimant.verifyClaimantEmail(req({ draftId, code: await latestCode(claim.claimant.email) }, uid));
    return { token, draftId, uid };
  }

  async function revision() {
    const { draftId, uid } = await startAction("edit");
    const claim = await getClaim(claimId);
    const departmentCode = claim.departmentCode;
    const input = form([receipt("r1", [{ fileId: claim.entries[0].fileIds[0] }], { allocations: [{ itemCode: `${departmentCode}01`, description: "다과", amount: "120" }] })],
      { committeeCode: claim.committeeCode, departmentCode });
    return () => claimant.resubmitClaim(req({ draftId, form: input }, uid));
  }

  async function cancellation() {
    const { token, draftId, uid } = await startAction("cancel");
    return () => claimant.cancelClaim(req({ token, draftId }, uid));
  }

  it("keeps same-assignee open counts and refuses an open round-one approval after editing", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    const edit = await revision();
    await expect(edit()).resolves.toMatchObject({ ok: true, round: 2 });
    expect(await openOf("training-support")).toBe(1);
    expect(await reason(staffApproval(u.training, "dept"))).toBe("claim_changed");
    expect(await reason(approve(as(u.training, { claimId, stage: "dept" })))).toBe("invalid_input");
    expect(await reason(staffApproval(u.training, "dept", 2))).toBe("ok");
  });

  it("serializes an in-flight department approval with a cancellation and only notifies a committed approver", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    const cancel = await cancellation();
    const [approved, cancelled] = await Promise.all([reason(staffApproval(u.training, "dept")), reason(cancel())]);
    expect(cancelled).toBe("ok");
    expect(["ok", "not_pending"]).toContain(approved);
    expect((await getClaim(claimId)).status).toBe("cancelled");
    expect(await openOf("training-support")).toBe(0);
    expect(await openOf("evangelism-chair")).toBe(0);
    expect(await mailEventsOf("approved_claim_withdrawn")).toHaveLength(approved === "ok" ? 1 : 0);
  });

  it("serializes the finance transfer with a claimant's revision", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    await staffApproval(u.training, "dept");
    const edit = await revision();
    const [approval, resubmission] = await Promise.all([reason(staffApproval(u.evChair, "chair")), reason(edit())]);
    const claim = await getClaim(claimId);
    const openWork = (await db.doc("roles/finance").get()).get("openWork");
    if (approval === "ok") {
      expect(resubmission).toBe("revision_stale");
      expect(claim).toMatchObject({ status: "finance_review", round: 1 });
      expect(openWork).toBe(1);
    } else {
      expect(["not_pending", "claim_changed"]).toContain(approval);
      expect(resubmission).toBe("ok");
      expect(claim).toMatchObject({ status: "dept_review", round: 2 });
      expect(openWork).toBe(0);
    }
  });

  async function enterAdminQueue() {
    await submit(claimId, "15.1", [inputReceipt]);
    await reassign("youth", "vision-chair", "dept");
    await staffApproval(u.visionChair, "dept");
    expect((await getClaim(claimId)).assignee.role).toBe("admin_queue");
  }

  it("settles assignment counters when an administrator reassigns during a claimant's revision", async () => {
    await enterAdminQueue();
    const edit = await revision();
    const [assignment, resubmission] = await Promise.all([reason(reassign(null, "facility-chair", "chair")), reason(edit())]);
    expect(["ok", "claim_changed"]).toContain(assignment);
    expect(resubmission).toBe("ok");
    expect(await openOf("facility-chair")).toBe(0);
    expect(await openOf("youth")).toBe(1);
    expect((await getClaim(claimId)).round).toBe(2);
    expect(await reason(reassign(null, "facility-chair", "chair"))).toBe("claim_changed");
  });

  it("records one final claim status when the aged queue rejection races a claimant cancellation", async () => {
    await enterAdminQueue();
    await db.doc(`claims/${claimId}`).update({ "assignee.since": Timestamp.fromMillis(Date.now() - 8 * 86_400_000) });
    const cancel = await cancellation();
    const [rejected, cancelled] = await Promise.all([
      reason(adminRejectQueuedDef.handler(asAdmin(u.admin, { claimId, stage: "chair", round: 1, reason: "처리할 위원장이 없습니다" }))),
      reason(cancel()),
    ]);
    expect(cancelled).toBe("ok");
    expect(["ok", "not_in_admin_queue"]).toContain(rejected);
    expect((await getClaim(claimId)).status).toBe("cancelled");
    expect(await mailEventsOf("approved_claim_withdrawn")).toHaveLength(1);
    expect(await openOf("vision-chair")).toBe(0);
  });

  it("keeps the notice for a delegated approver when round two is returned to the original department", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    const configured = await delegate();
    await processRedirectMove(configured.moveId!);
    await staffApproval(u.literature, "dept");
    const edit = await revision();
    await expect(edit()).resolves.toMatchObject({ ok: true, round: 2 });
    expect((await getClaim(claimId)).assignee).toMatchObject({ accountId: "literature", via: "redirect" });
    const priorRound = (await duplicateRefs.claim(claimId).collection("rounds").doc("1").get()).data();
    expect(priorRound?.assignments).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "dept", accountId: "training-support", via: "normal" }),
      expect.objectContaining({ stage: "dept", accountId: "literature", via: "redirect" }),
    ]));
    expect((await mailEventsOf("approval_request")).filter((event) => event.data.round === 2 && event.to[0]?.accountId === "literature")).toHaveLength(1);
    const release = await endDelegation();
    expect(await processRedirectReturn(release.returnId!)).toMatchObject({ returned: 1, status: "done" });
    expect((await getClaim(claimId)).assignee).toMatchObject({ accountId: "training-support", via: "normal" });
    const notice = await mailEventsOf("approved_claim_resubmitted");
    expect(notice).toHaveLength(1);
    expect(notice[0].to[0]).toMatchObject({ accountId: "literature" });
    expect(await openOf("training-support")).toBe(1);
    expect(await openOf("literature")).toBe(0);
  });

  it("ignores round two in a queued delegation return after revision already routed it to the original", async () => {
    await delegate();
    await submit(claimId, "10.2", [inputReceipt]);
    const release = await endDelegation();
    const edit = await revision();
    await expect(edit()).resolves.toMatchObject({ ok: true, round: 2 });
    expect(await processRedirectReturn(release.returnId!)).toMatchObject({ returned: 0, status: "done" });
    expect((await getClaim(claimId)).assignee).toMatchObject({ accountId: "training-support", via: "normal" });
    expect(await openOf("training-support")).toBe(1);
    expect(await openOf("literature")).toBe(0);
  });

  it("does not move round two twice when a delegation starts during a claimant revision", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    const edit = await revision();
    const [configured, edited] = await Promise.all([delegate(), edit()]);
    expect(edited).toMatchObject({ ok: true, round: 2 });
    await processRedirectMove(configured.moveId!);
    expect((await getClaim(claimId)).assignee).toMatchObject({ accountId: "literature", via: "redirect" });
    expect(await openOf("literature")).toBe(1);
    expect(await openOf("training-support")).toBe(0);
    expect((await processRedirectMove(configured.moveId!)).moved).toBe(0);
  });

  it("preserves the original reservations and charges one rejection when a voluntary edit duplicates another claim's file", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    await submit("OTHER", "10.2", [{ ...inputReceipt, imageSeed: 52, date: "2026-11-16" }]);
    const original = await getClaim(claimId);
    const ledger = duplicateRefs.ledger(claimId);
    const oldHash = duplicateRefs.fileHash(createHash("sha256").update(await image(51)).digest("hex"));
    const [beforeLedger, beforeHash] = await Promise.all([ledger.get(), oldHash.get()]);
    const { draftId, uid } = await startAction("edit");
    const slotId = await uploadClaimFile(uid, draftId, await image(52));
    const input = form([receipt("r1", [{ slotId }], { allocations: [{ itemCode: "10.201", description: "다과", amount: "120" }] })],
      { departmentCode: "10.2" });
    const result = await claimant.resubmitClaim(req({ draftId, form: input }, uid));
    expect(result).toMatchObject({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_file" }] });
    await expect(claimant.resubmitClaim(req({ draftId, form: input }, uid))).resolves.toEqual(result);
    expect((await getClaim(claimId)).entries).toEqual(original.entries);
    expect((await getClaim(claimId)).round).toBe(1);
    expect((await ledger.get()).data()).toEqual(beforeLedger.data());
    expect((await oldHash.get()).data()).toEqual(beforeHash.data());
    expect((await db.doc(`drafts/${draftId}`).get()).data()).toMatchObject({ rejectCount: 1, lock: null });
    expect((await db.collection("claimantLimits").get()).docs.map((d) => d.get("count"))).toEqual([1, 1, 1]);
  });

  it("counts two voluntary revisions toward the 10-round limit and still allows approval or subsequent rejection", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    await duplicateRefs.claim(claimId).update({ round: 8 });
    await expect((await revision())()).resolves.toMatchObject({ ok: true, round: 9 });
    const round9 = await getClaim(claimId);
    const atNine = await claimant.getMyClaim(req({ token: mintClaimToken(claimId, round9, "view") }));
    expect(atNine.actions).toMatchObject({ lastChance: true, roundsLeft: 1, canRevise: true });
    await expect((await revision())()).resolves.toMatchObject({ ok: true, round: 10 });
    await expect(staffApproval(u.training, "dept", 10)).resolves.toMatchObject({ status: "chair_review" });
    await rejectClaimDef.handler(as(u.evChair, { claimId, stage: "chair", round: 10, reason: "청구 내용을 확인해 주세요" }));
    const round10 = await getClaim(claimId);
    const atTen = await claimant.getMyClaim(req({ token: mintClaimToken(claimId, round10, "view") }));
    expect(atTen.actions).toMatchObject({ lastChance: false, roundsLeft: 0, canRevise: false, editToken: null, cancelToken: expect.any(String) });
    expect(await reason(claimant.startClaimRevision(req({ token: mintClaimToken(claimId, round10, "edit") })))).toBe("revision_limit_reached");
    const { draftId } = await verifiedDraft("q67-lookup", round10.claimant.email);
    await claimant.requestClaimLinks(req({ draftId }, "q67-lookup"));
    const resend = await mailEventsOf("deposit_links_resend");
    expect(resend[0].data.items).toEqual([{ claimId, claimNo: round10.claimNo, purposes: ["view", "cancel"] }]);
  });

  it("displays the restoration reason on a recovered pending claim and does not notify the former approver again", async () => {
    await submit(claimId, "10.2", [inputReceipt]);
    await staffApproval(u.training, "dept");
    const cancel = await cancellation();
    await cancel();
    await adminRestoreCancelledClaimDef.handler(asAdmin(u.admin, { claimId, reason: "실수로 취소한 청구를 복구합니다" }));
    const restored = await getClaim(claimId);
    expect(restored).toMatchObject({ status: "rejected", restoreNo: 1, rejection: null, approvals: { dept: null }, restoreInfo: { fromStatus: "chair_review" } });
    const detail = await claimant.getMyClaim(req({ token: mintClaimToken(claimId, restored, "view") }));
    expect(detail.restored).toEqual({ reason: "실수로 취소한 청구를 복구합니다" });
    const edited = await revision();
    await expect(edited()).resolves.toMatchObject({ ok: true, round: 2 });
    expect(await mailEventsOf("approved_claim_withdrawn")).toHaveLength(1);
    expect(await mailEventsOf("approved_claim_resubmitted")).toHaveLength(0);
  });
});
