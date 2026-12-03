// listClaimEvents / getReceiptUrl / getClaimRoundDiff / getClaimContact (design 10.1.6, 10.2, 5.8, 6.6).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { approveClaimDef, rejectClaimDef } from "../../src/claims/approve";
import { getClaimContactDef, getClaimRoundDiffDef, getReceiptUrlDef, listClaimEventsDef } from "../../src/claims/read";
import { resetEmulators } from "../helpers";
import { as, asAdmin, getClaim, makeClaim, reason, seedOrg } from "./fixtures";

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
});

const entry = (receiptId: string, fileId: string, amount: number, desc = "다과") => ({
  receiptId,
  receiptDate: "2026-11-15",
  merchant: "Costco",
  merchantKey: "costco",
  receiptAmountCents: amount,
  fileIds: [fileId],
  allocations: [{ itemCode: "10.201", itemName: "다과", description: desc, amountCents: amount }],
  claimedCents: amount,
  partialReason: null,
  duplicateException: null,
});

/**
 * Round 1 in 10.2 (training-support) rejected, resubmitted as round 2 in 20.1 (facility): what the claimant
 * module's resubmitClaim leaves behind (rounds/1 + new claim fields).
 */
async function resubmittedClaim() {
  const id = await makeClaim("10.2", { entries: [entry("r1", "f1", 1000), entry("r2", "f2", 2000)] });
  await rejectClaimDef.handler(as(u.training, { claimId: id, stage: "dept", round: 1, reason: "항목이 틀렸습니다" }));
  const c1 = await getClaim(id);
  await db.doc(`claims/${id}/rounds/1`).set({
    round: 1,
    submittedAt: c1.submittedAt,
    committeeCode: "10",
    departmentCode: "10.2",
    entries: c1.entries,
    totalCents: 3000,
    effectivePayee: c1.effectivePayee,
    assignments: [],
    viewerIds: c1.viewerIds,
    approvals: c1.approvals,
    rejection: c1.rejection,
  });
  await db.doc(`claims/${id}`).update({
    round: 2,
    status: "dept_review",
    committeeCode: "20",
    departmentCode: "20.1",
    entries: [entry("r1", "f1", 1500, "다과 수정"), entry("r3", "f3", 500)],
    totalCents: 2000,
    assignee: { stage: "dept", accountId: "facility", role: null, via: "normal", redirectedFrom: null, since: Timestamp.now() },
    currentAssigneeIds: ["facility"],
    viewerIds: ["facility", "facility-chair"],
    rejection: null,
  });
  await db.collection(`claims/${id}/events`).add({ type: "resubmitted", round: 2, stage: "dept", actor: "claimant", fromStatus: "rejected", toStatus: "dept_review", at: Timestamp.now() });
  return id;
}

describe("listClaimEvents", () => {
  it("returns only events of rounds the caller may view", async () => {
    const id = await resubmittedClaim();
    const old = await listClaimEventsDef.handler(as(u.training, { claimId: id }));
    expect(old.rounds).toEqual([1]);
    expect(old.events.every((e) => e.round === 1)).toBe(true);
    expect(old.events.map((e) => e.type)).toEqual(["rejected"]);
    const cur = await listClaimEventsDef.handler(as(u.facility, { claimId: id }));
    expect(cur.rounds).toEqual([2]);
    expect(cur.events.map((e) => e.type)).toEqual(["resubmitted"]);
    const fin = await listClaimEventsDef.handler(as(u.finance, { claimId: id }));
    expect(fin.rounds).toEqual([1, 2]);
    expect(await reason(listClaimEventsDef.handler(as(u.literature, { claimId: id })))).toBe("not_viewer");
  });
});

describe("getClaimRoundDiff", () => {
  it("compares viewable rounds and hides others", async () => {
    const id = await resubmittedClaim();
    const d = await getClaimRoundDiffDef.handler(as(u.finance, { claimId: id }));
    expect(d.available).toBe(true);
    if (!d.available) return;
    expect(d.departmentChanged).toBe(true);
    expect(d.departmentNames).toEqual({ "10.2": "훈련지원부", "20.1": "시설부" });
    expect(d.previousRejection?.reason).toBe("항목이 틀렸습니다");
    const by = Object.fromEntries(d.receipts.map((r) => [r.receiptId, r]));
    expect(by.r1.change).toBe("changed");
    expect(by.r1.fields).toEqual(expect.arrayContaining(["receiptAmountCents", "allocations", "claimedCents"]));
    expect(by.r2.change).toBe("removed");
    expect(by.r3.change).toBe("added");
    // The new department's leader never saw round 1.
    expect((await getClaimRoundDiffDef.handler(as(u.facility, { claimId: id }))).available).toBe(false);
  });
});

/**
 * Storage emulators of all slots share os.tmpdir()/firebase/storage, so another slot shutting down can delete
 * blobs mid-upload. Retry the fixture upload (environmental, not product behavior).
 */
async function saveWithRetry(path: string, body: Buffer) {
  for (let i = 0; ; i++) {
    try {
      await bucket().file(path).save(body, { contentType: "image/jpeg", resumable: false });
      return;
    } catch (e) {
      if (i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

describe("getReceiptUrl", () => {
  it("checks round visibility and file membership, then returns a short-lived URL", async () => {
    const id = await resubmittedClaim();
    for (const f of ["f1", "f2", "f3"]) {
      const path = `claims/${id}/files/${f}/lock/receipt.jpg`;
      await saveWithRetry(path, Buffer.from(`img-${f}`));
      await db.doc(`claims/${id}/files/${f}`).set({ fileId: f, path, generation: "1", fileName: `${f}.jpg`, contentType: "image/jpeg", pages: 1 });
    }
    // Current approver: round 2 files only.
    const ok = await getReceiptUrlDef.handler(as(u.facility, { claimId: id, round: 2, fileId: "f3" }));
    expect(ok.contentType).toBe("image/jpeg");
    const body = await (await fetch(ok.url)).text();
    expect(body).toBe("img-f3");
    expect(await reason(getReceiptUrlDef.handler(as(u.facility, { claimId: id, round: 2, fileId: "f2" })))).toBe("file_not_in_round");
    expect(await reason(getReceiptUrlDef.handler(as(u.facility, { claimId: id, round: 1, fileId: "f2" })))).toBe("not_viewer");
    // Previous department leader: round 1 only.
    expect((await getReceiptUrlDef.handler(as(u.training, { claimId: id, round: 1, fileId: "f2" }))).receiptId).toBe("r2");
    expect(await reason(getReceiptUrlDef.handler(as(u.training, { claimId: id, round: 2, fileId: "f3" })))).toBe("not_viewer");
    // Re-checked right before issuing.
    await db.doc(`authAccounts/${u.facility}`).update({ status: "retired" });
    expect(await reason(getReceiptUrlDef.handler(as(u.facility, { claimId: id, round: 2, fileId: "f3" })))).toBe("login_not_active");
  });
});

describe("getClaimContact", () => {
  it("is for finance and admin only", async () => {
    const id = await makeClaim("10.2");
    await db.doc(`claims/${id}/private/contact`).set({
      claimantPhone: "+14085551234",
      claimantAddress: null,
      payeeAddress: null,
      effectiveAddress: null,
    });
    expect(await reason(getClaimContactDef.handler(as(u.training, { claimId: id })))).toBe("wrong_account_type");
    expect((await getClaimContactDef.handler(as(u.finance, { claimId: id }))).claimantPhone).toBe("+14085551234");
    expect((await getClaimContactDef.handler(asAdmin(u.admin, { claimId: id }))).claimantPhone).toBe("+14085551234");
  });
});

void approveClaimDef;
