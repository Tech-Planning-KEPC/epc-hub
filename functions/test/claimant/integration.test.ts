// End-to-end submit through the REAL routing (claims/routing), reservations (duplicates/reserve) and eligibility
// (payments/eligibility) — no vi.mock. Uses the Firestore and Storage emulators of the slot.
import { beforeEach, describe, expect, it } from "vitest";
import { resetEmulators, seedActiveAccount } from "../helpers";
import { bucket, db } from "../../src/lib/firebase";
import { sha256Hex } from "../../src/lib/links";
import { metaKeyOf } from "../../src/duplicates/keys";
import { checkOrg } from "../../src/claimant/pipeline";
import { H, form, jpeg, latestCode, receipt, req, seedOrg, upload } from "./util";

beforeEach(async () => {
  await resetEmulators();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
  await seedActiveAccount("new-life-evangelism", "dept", "10.1");
  await seedActiveAccount("evangelism-chair", "chair", "10");
});

async function draftFor(uid: string, email: string) {
  const { draftId } = await H.createDraft(req({}, uid));
  await H.sendClaimantEmailCode(req({ draftId, email }, uid));
  // The code is read from the claimant_email_code mail event (the only place it exists in clear).
  const code = await latestCode(email);
  expect(code).toMatch(/^\d{6}$/);
  const v = await H.verifyClaimantEmail(req({ draftId, code, rememberDevice: false }, uid));
  expect(v).toMatchObject({ verified: true });
  return draftId;
}

const mailOf = async (claimId: string) =>
  (await db.collection("mailEvents").where("claimId", "==", claimId).get()).docs.map((d) => d.data());

describe("submitClaim with real routing / reserve / eligibility", () => {
  it("commits claim, files, reservations, assignment, mail and scan; then same_file / same_info / exception", async () => {
    const img = await jpeg(42, 200, 150);
    const sha = sha256Hex(img);

    // ---- first claim ----
    const d1 = await draftFor("anon-1", "first@example.com");
    const s1 = await upload("anon-1", d1, img);
    // the upload really went to uploads/{uid}/{draftId}/{slotId}
    const slot = (await db.doc(`drafts/${d1}/slots/${s1}`).get()).data()!;
    expect(slot).toMatchObject({ uid: "anon-1", draftId: d1, status: "open" });
    const [exists] = await bucket().file(`uploads/anon-1/${d1}/${s1}`).exists();
    expect(exists).toBe(true);

    const res = await H.submitClaim(req({ draftId: d1, form: form([receipt("r1", [{ slotId: s1 }])]) }, "anon-1"));
    if (!res.ok) throw new Error(JSON.stringify(res));
    const claimId = res.claimId;

    const claim = (await db.doc(`claims/${claimId}`).get()).data()!;
    expect(claim).toMatchObject({
      status: "dept_review",
      round: 1,
      departmentCode: "10.1",
      totalCents: 12000,
      currentAssigneeIds: ["new-life-evangelism"],
      assignee: { stage: "dept", accountId: "new-life-evangelism", via: "normal" },
      duplicateScan: { round: 1, status: "pending" },
      revisionDraftId: null,
      usedItemCodes: ["10.102"],
    });
    expect(claim.viewerIds.sort()).toEqual(["evangelism-chair", "new-life-evangelism"]);
    expect(claim.firstSubmittedAt.toMillis()).toBe(claim.submittedAt.toMillis());

    const files = (await db.collection(`claims/${claimId}/files`).get()).docs.map((d) => d.data());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ originalSha256: sha, contentType: "image/jpeg", addedInRound: 1 });
    const [stored] = await bucket().file(files[0].path).exists();
    expect(stored).toBe(true);
    expect(claim.entries[0].fileIds).toEqual([files[0].fileId]);
    // temporary upload deleted after commit
    expect((await bucket().file(`uploads/anon-1/${d1}/${s1}`).exists())[0]).toBe(false);

    // reservations: ① file hash, ② date_amount summary + member
    const fh = (await db.doc(`receiptFileHashes/${sha}`).get()).data()!;
    expect(fh).toMatchObject({ claimId, receiptId: "r1", fileId: files[0].fileId, status: "active", round: 1 });
    const mk = metaKeyOf("2026-11-15", 12000);
    const summary = (await db.doc(`receiptMetaKeys/${mk}`).get()).data()!;
    expect(summary.activeCount).toBe(1);
    const members = (await db.collection(`receiptMetaKeys/${mk}/members`).get()).docs.map((d) => d.data());
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ claimId, receiptId: "r1", status: "active", exception: false });

    // assignment counter on the leader account
    expect((await db.doc("users/new-life-evangelism").get()).data()!.openAssignments).toBe(1);
    expect((await db.doc("users/evangelism-chair").get()).data()!.openAssignments).toBe(0);

    // mail events: claimant receipt + approval request to the leader
    const mails = await mailOf(claimId);
    expect(mails.map((m) => m.type).sort()).toEqual(["approval_request", "claim_received"]);
    expect(mails.find((m) => m.type === "approval_request")!.to).toEqual([
      expect.objectContaining({ kind: "account", accountId: "new-life-evangelism" }),
    ]);
    expect(mails.find((m) => m.type === "claim_received")!.to).toEqual([{ kind: "claimant", email: "first@example.com" }]);

    // duplicate scan job queued (enqueueDuplicateScan after commit)
    expect((await db.doc(`scanJobs/${claimId}_1`).get()).data()).toMatchObject({ kind: "scan", claimId, round: 1, status: "queued" });
    expect((await db.doc(`drafts/${d1}`).get()).data()!.status).toBe("submitted");

    // ---- second claim, same file → same_file ----
    const d2 = await draftFor("anon-2", "second@example.com");
    const s2 = await upload("anon-2", d2, img);
    const r2 = await H.submitClaim(
      req({ draftId: d2, form: form([receipt("r1", [{ slotId: s2 }], { receiptDate: "2026-11-10", merchant: "Target" })]) }, "anon-2"),
    );
    expect(r2).toEqual({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_file" }] });

    // ---- different file but same date / amount / merchant → same_info ----
    const s3 = await upload("anon-2", d2, await jpeg(43, 200, 150));
    const sameInfoForm = form([receipt("r1", [{ slotId: s3 }], { merchant: "COSTCO #123" })]);
    const r3 = await H.submitClaim(req({ draftId: d2, form: sameInfoForm }, "anon-2"));
    expect(r3).toEqual({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    // nothing was written for the rejected runs
    expect((await db.collection("claims").get()).size).toBe(1);
    expect((await db.doc(`drafts/${d2}`).get()).data()!.lock ?? null).toBeNull();

    // ---- with an exception reason it passes ----
    const withReason = form([receipt("r1", [{ slotId: s3 }], { merchant: "COSTCO #123", exceptionReason: "같은 날 두 번 따로 결제했습니다" })]);
    const r4 = await H.submitClaim(req({ draftId: d2, form: withReason }, "anon-2"));
    if (!r4.ok) throw new Error(JSON.stringify(r4));
    expect(r4.claimNo).not.toBe(res.claimNo);
    const c2 = (await db.doc(`claims/${r4.claimId}`).get()).data()!;
    expect(c2.duplicateWarnings).toEqual([{ receiptId: "r1", kind: "override", reason: "같은 날 두 번 따로 결제했습니다" }]);
    expect(c2.entries[0].duplicateException).toEqual({ reason: "같은 날 두 번 따로 결제했습니다" });
    const members2 = (await db.collection(`receiptMetaKeys/${mk}/members`).where("claimId", "==", r4.claimId).get()).docs;
    expect(members2.map((d) => d.data())).toEqual([expect.objectContaining({ status: "active", exception: true })]);
    expect((await db.doc(`receiptMetaKeys/${mk}`).get()).data()!.activeCount).toBe(2);
    expect((await db.doc("users/new-life-evangelism").get()).data()!.openAssignments).toBe(2);
    // the first file's reservation still belongs to the first claim
    expect((await db.doc(`receiptFileHashes/${sha}`).get()).data()!.claimId).toBe(claimId);
  });

  it("refuses a department in 'closing' status and a non-claimable committee", async () => {
    await db.doc("departments/10.1").update({ status: "closing" });
    const d = await draftFor("anon-3", "third@example.com");
    const s = await upload("anon-3", d, await jpeg(50));
    const run = () => H.submitClaim(req({ draftId: d, form: form([receipt("r1", [{ slotId: s }])]) }, "anon-3"));
    await expect(run()).rejects.toMatchObject({ details: { reason: "department_closed" } });
    await db.doc("departments/10.1").update({ status: "active" });
    await db.doc("committees/10").update({ claimable: false });
    await expect(run()).rejects.toMatchObject({ details: { reason: "department_closed" } });
    await db.doc("committees/10").update({ claimable: true });
    const ok = await run();
    expect(ok.ok).toBe(true);
  });

  it("checkDraftDuplicates agrees with submit about exception reasons inside one claim", async () => {
    const d = await draftFor("anon-4", "fourth@example.com");
    const base = { receiptDate: "2026-11-15", merchant: "Costco", receiptAmount: "120" };
    const a = { receiptId: "a", ...base, fileHashes: ["a".repeat(64)] };
    const b = { receiptId: "b", ...base, fileHashes: ["b".repeat(64)] };
    const r1 = await H.checkDraftDuplicates(req({ draftId: d, receipts: [a, b] }, "anon-4"));
    expect(r1.conflicts.map((c) => `${c.receiptId}:${c.kind}`).sort()).toEqual(["a:same_info_in_claim", "b:same_info_in_claim"]);
    const r2 = await H.checkDraftDuplicates(
      req({ draftId: d, receipts: [{ ...a, exceptionReason: "같은 날 두 번 따로 결제했습니다" }, b] }, "anon-4"),
    );
    expect(r2.conflicts).toEqual([{ receiptId: "b", kind: "same_info_in_claim", withReceiptIds: ["a"] }]);
  });
});

describe("checkOrg (submit and resubmit share it)", () => {
  const f = { committeeCode: "10", departmentCode: "10.1", receipts: [{ receiptId: "r1", allocations: [{ itemCode: "10.102" }] }] } as any;
  const dept = { code: "10.1", committeeCode: "10", active: true, claimable: true } as any;
  const com = { code: "10", active: true, claimable: true } as any;
  const item = { code: "10.102", departmentCode: "10.1", active: true, claimable: true } as any;
  const run = (d: any, c: any, it: any = item, routeOk = true) =>
    checkOrg(f, { dept: d, committee: c, items: new Map([["10.102", it]]) }, routeOk);

  it("needs active && claimable && status active (missing = active) on both organizations", () => {
    expect(run(dept, com)).toEqual({ deptOk: true, badItems: [] });
    expect(run({ ...dept, status: "active" }, { ...com, status: "active" }).deptOk).toBe(true);
    expect(run({ ...dept, status: "closing" }, com).deptOk).toBe(false);
    expect(run(dept, { ...com, status: "closed" }).deptOk).toBe(false);
    expect(run({ ...dept, claimable: false }, com).deptOk).toBe(false);
    expect(run(dept, { ...com, active: false }).deptOk).toBe(false);
    expect(run({ ...dept, committeeCode: "20" }, com).deptOk).toBe(false);
    expect(run(dept, com, item, false).deptOk).toBe(false);
  });

  it("flags items that are inactive, not claimable, missing or in another department", () => {
    const bad = [{ receiptId: "r1", itemCode: "10.102" }];
    expect(run(dept, com, { ...item, active: false }).badItems).toEqual(bad);
    expect(run(dept, com, { ...item, claimable: false }).badItems).toEqual(bad);
    expect(run(dept, com, { ...item, departmentCode: "10.2" }).badItems).toEqual(bad);
    expect(run(dept, com, null).badItems).toEqual(bad);
  });
});
