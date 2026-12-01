import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators } from "../helpers";
import { bucket, db } from "../../src/lib/firebase";
import { sha256Hex } from "../../src/lib/links";
import { fake } from "./fakes";
import { H, errReason, form, jpeg, pdf, receipt, req, seedOrg, submitSimple, upload, verifiedDraft } from "./util";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});

describe("submitClaim", () => {
  it("creates the claim with server-computed totals, files, contact, events, counters, and mail in one commit", async () => {
    const { draftId } = await verifiedDraft("anon-1", "Hong@Example.com");
    const img = await jpeg(10, 300, 200);
    const s1 = await upload("anon-1", draftId, img);
    const s2 = await upload("anon-1", draftId, await pdf(2), "application/pdf");
    const s3 = await upload("anon-1", draftId, await jpeg(11));
    const res = await H.submitClaim(
      req({
        draftId,
        form: form(
          [
            receipt("r1", [{ slotId: s1 }, { slotId: s2 }], {
              receiptAmount: "120.00",
              allocations: [
                { itemCode: "10.102", description: "다과", amount: "70.50" },
                { itemCode: "10.103", description: "전도지", amount: "40" },
              ],
              partialReason: "개인 구매분 제외",
            }),
            receipt("r2", [{ slotId: s3 }], { merchant: null, noMerchant: true, receiptDate: "2026-11-01", receiptAmount: "9.99", allocations: [{ itemCode: "10.102", description: "물", amount: "9.99" }] }),
          ],
          { claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "408-555-1234", delivery: "mail", address: { line1: "1 Main St", city: "San Jose", state: "ca", zip: "95112" } } },
        ),
      }, "anon-1"),
    );
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.claimNo).toMatch(/^2026-0001$/);

    const claim = (await db.doc(`claims/${res.claimId}`).get()).data()!;
    expect(claim).toMatchObject({
      status: "dept_review",
      round: 1,
      departmentName: "새생명전도부",
      committeeName: "전도위원회",
      totalCents: 11050 + 999,
      claimantEmailKey: "hong@example.com",
      currentAssigneeIds: ["new-life-evangelism"],
      linkVersion: 1,
      duplicateScan: { round: 1, status: "pending" },
      effectivePayee: { nameEn: "GILDONG HONG", delivery: "mail" },
    });
    expect(claim.entries[0].claimedCents).toBe(11050);
    expect(claim.entries[0].allocations[1].itemName).toBe("전도지");
    expect(claim.entries[1]).toMatchObject({ merchant: null, noMerchant: true, merchantKey: null });
    expect(claim.usedItemCodes.sort()).toEqual(["10.102", "10.103"]);
    expect(JSON.stringify(claim)).not.toContain("Main St"); // address only in private/contact
    const contact = (await db.doc(`claims/${res.claimId}/private/contact`).get()).data()!;
    expect(contact.effectiveAddress).toMatchObject({ line1: "1 Main St", state: "CA" });

    // Files: original hash of the uploaded bytes vs stored (re-encoded) hash; stored copy is attachment-only.
    const files = await db.collection(`claims/${res.claimId}/files`).get();
    expect(files.size).toBe(3);
    const f1 = files.docs.map((d) => d.data()).find((f) => f.fileId === claim.entries[0].fileIds[0])!;
    expect(f1.originalSha256).toBe(sha256Hex(img));
    expect(f1.storedSha256).not.toBe(f1.originalSha256);
    expect(f1.contentType).toBe("image/jpeg");
    const pdfDoc = files.docs.map((d) => d.data()).find((f) => f.contentType === "application/pdf")!;
    expect(pdfDoc.pages).toBe(2);
    expect(pdfDoc.storedSha256).toBe(pdfDoc.originalSha256);
    expect(f1.path).toMatch(new RegExp(`^claims/${res.claimId}/files/${f1.fileId}/l_`));
    const [meta] = await bucket().file(f1.path).getMetadata();
    expect(meta.contentDisposition).toMatch(/^attachment;/);
    expect(String(meta.generation)).toBe(f1.generation);

    expect((await db.doc("itemCodes/10.102").get()).data()!.usedCount).toBe(1);
    expect((await db.doc("counters/claims-2026").get()).data()!.next).toBe(2);
    const events = await db.collection(`claims/${res.claimId}/events`).get();
    expect(events.docs.map((d) => d.data().type)).toEqual(["submitted"]);
    const mails = (await db.collection("mailEvents").where("type", "==", "claim_received").get()).docs.map((d) => d.data());
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual([{ kind: "claimant", email: "Hong@Example.com" }]);
    expect(JSON.stringify(mails[0].data)).not.toMatch(/token|#t=/);
    // 6.8: the duplicate-scan job is written in the commit transaction (not after it).
    expect(fake.scanCalls).toEqual([]);
    expect((await db.doc(`scanJobs/${res.claimId}_1`).get()).data()).toMatchObject({ kind: "scan", claimId: res.claimId, round: 1, attempts: 0, status: "queued" });
    expect(fake.reserveCalls[0].mode).toBe("submit");
    const d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d).toMatchObject({ status: "submitted", lock: null, claimId: res.claimId });

    // Same draft again: returns the same claim, nothing new.
    const again = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: s1 }])]) }, "anon-1"));
    expect(again).toEqual(res);
    expect((await db.collection("claims").get()).size).toBe(1);
  });

  it("rejects bad input before taking the lock (amounts, partial reason, future date, address)", async () => {
    const { draftId } = await verifiedDraft("anon-1", "a@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(1));
    const bad = form([
      receipt("r1", [{ slotId }], {
        receiptAmount: "1.234",
        receiptDate: "2099-01-01",
        merchant: "   ",
        allocations: [{ itemCode: "10.102", description: "x", amount: "0" }],
      }),
    ], { claimant: { nameKo: "홍", nameEn: "홍길동", phone: "1", delivery: "mail", address: null } });
    try {
      await H.submitClaim(req({ draftId, form: bad }, "anon-1"));
      throw new Error("should fail");
    } catch (e: any) {
      expect(e.details.reason).toBe("form_invalid");
      const reasons = e.details.errors.map((x: any) => x.reason);
      expect(reasons).toEqual(expect.arrayContaining(["amount_invalid", "date_in_future", "merchant_required", "name_en_invalid", "phone_invalid", "address_required"]));
    }
    const partial = form([receipt("r1", [{ slotId }], { receiptAmount: "100", allocations: [{ itemCode: "10.102", description: "x", amount: "50" }] })]);
    expect(await errReason(H.submitClaim(req({ draftId, form: partial }, "anon-1")))).toBe("form_invalid");
    const over = form([receipt("r1", [{ slotId }], { receiptAmount: "10", allocations: [{ itemCode: "10.102", description: "x", amount: "10.01" }] })]);
    expect(await errReason(H.submitClaim(req({ draftId, form: over }, "anon-1")))).toBe("form_invalid");
    expect((await db.doc(`drafts/${draftId}`).get()).data()!.lock).toBeNull();
  });

  it("requires a verified email and blocks new claims for blocked emails (lock released, draft kept)", async () => {
    const { draftId: unverified } = await H.createDraft(req({}, "anon-2"));
    expect(await errReason(H.submitClaim(req({ draftId: unverified, form: form([receipt("r1", [{ slotId: "s_aaaaaaaaaa" }])]) }, "anon-2")))).toBe(
      "email_not_verified",
    );
    fake.blocked = true;
    const { draftId, res } = await submitSimple("anon-1", "b@example.com").catch(async (e) => ({ draftId: "", res: e }));
    expect(res?.details?.reason).toBe("claimant_blocked");
    void draftId;
    const drafts = await db.collection("drafts").where("uid", "==", "anon-1").get();
    expect(drafts.docs[0].data()).toMatchObject({ status: "open", lock: null });
  });

  it("rejects inactive or other-department item codes and closed departments", async () => {
    const { draftId } = await verifiedDraft("anon-1", "c@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(2));
    const r = (code: string) => form([receipt("r1", [{ slotId }], { allocations: [{ itemCode: code, description: "x", amount: "120" }] })]);
    expect(await errReason(H.submitClaim(req({ draftId, form: r("10.104") }, "anon-1")))).toBe("item_unavailable");
    expect(await errReason(H.submitClaim(req({ draftId, form: r("10.201") }, "anon-1")))).toBe("item_unavailable");
    expect(await errReason(H.submitClaim(req({ draftId, form: { ...r("10.102"), departmentCode: "10.9" } }, "anon-1")))).toBe("department_closed");
    const ok = await H.submitClaim(req({ draftId, form: r("10.102") }, "anon-1"));
    expect(ok.ok).toBe(true);
  });

  it("validates real file content: type sniffing, PDF page limit, missing upload", async () => {
    const { draftId } = await verifiedDraft("anon-1", "d@example.com");
    const fakeJpeg = await upload("anon-1", draftId, Buffer.from("<html>not an image</html>"));
    expect(await errReason(H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: fakeJpeg }])]) }, "anon-1")))).toBe(
      "file_type_not_allowed",
    );
    const longPdf = await upload("anon-1", draftId, await pdf(21), "application/pdf");
    expect(await errReason(H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: longPdf }])]) }, "anon-1")))).toBe(
      "pdf_too_many_pages",
    );
    const s = await H.createUploadSlot(req({ draftId, sizeBytes: 100, contentType: "image/jpeg" }, "anon-1"));
    expect(await errReason(H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: s.slotId }])]) }, "anon-1")))).toBe(
      "upload_missing",
    );
    // Each rejection released the lock immediately.
    expect((await db.doc(`drafts/${draftId}`).get()).data()!.lock).toBeNull();
  });

  it("records duplicate decisions, does not charge exact retries or reason-only exemptions, and keeps the draft", async () => {
    const first = await submitSimple("anon-1", "first@example.com", 5);
    expect(first.res.ok).toBe(true);

    // Same date+amount+merchant (②) from a different file.
    const { draftId } = await verifiedDraft("anon-2", "second@example.com");
    const slotId = await upload("anon-2", draftId, await jpeg(6));
    const f = form([receipt("r1", [{ slotId }])]);
    const r1 = await H.submitClaim(req({ draftId, form: f }, "anon-2"));
    expect(r1).toEqual({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info" }] });
    let d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d).toMatchObject({ status: "open", lock: null, rejectCount: 1 });
    expect((await db.collection("submitDecisions").where("result", "==", "rejected").get()).size).toBe(1);

    // Exact retry: same key, stored decision returned, not charged again.
    const r2 = await H.submitClaim(req({ draftId, form: f }, "anon-2"));
    expect(r2).toEqual(r1);
    d = (await db.doc(`drafts/${draftId}`).get()).data()!;
    expect(d.rejectCount).toBe(1);

    // [다른 영수증입니다]: adding only a reason to the ② card is accepted (exception member) and not charged.
    const withReason = form([receipt("r1", [{ slotId }], { exceptionReason: "같은 날 두 번 결제했습니다" })]);
    const r3 = await H.submitClaim(req({ draftId, form: withReason }, "anon-2"));
    expect(r3.ok).toBe(true);
    const claim = (await db.doc(`claims/${(r3 as any).claimId}`).get()).data()!;
    expect(claim.entries[0].duplicateException).toEqual({ reason: "같은 날 두 번 결제했습니다" });
    expect(claim.duplicateWarnings).toEqual([{ receiptId: "r1", kind: "override", reason: "같은 날 두 번 결제했습니다" }]);
  });

  it("same file (①) is charged, limits a draft to 5 charged rejections, and copies of rejected runs are deleted", async () => {
    const img = await jpeg(7);
    expect((await submitSimple("anon-1", "one@example.com", 7)).res.ok).toBe(true);
    const { draftId } = await verifiedDraft("anon-2", "two@example.com");
    const slotId = await upload("anon-2", draftId, img);
    for (let i = 0; i < 5; i++) {
      // Change the merchant each time so it is a new key; the same-file conflict remains.
      const r = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }], { merchant: `Shop ${i}`, receiptAmount: `${i + 1}`, allocations: [{ itemCode: "10.102", description: "x", amount: `${i + 1}` }] })]) }, "anon-2"));
      expect(r).toMatchObject({ ok: false, reason: "duplicate", conflicts: [{ kind: "same_file" }] });
    }
    const limited = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId }], { merchant: "Shop X" })]) }, "anon-2"));
    expect(limited).toEqual({ ok: false, reason: "duplicate_limit" });
    const [files] = await bucket().getFiles({ prefix: "claims/" });
    const committed = (await db.collectionGroup("files").get()).docs.map((d) => d.data().path);
    expect(files.map((f) => f.name).sort()).toEqual(committed.sort()); // only the committed claim's copy remains
  });

  it("two drafts with the same file submitted at once: exactly one succeeds", async () => {
    const img = await jpeg(9);
    const a = await verifiedDraft("anon-a", "a@example.com");
    const b = await verifiedDraft("anon-b", "b@example.com");
    const sa = await upload("anon-a", a.draftId, img);
    const sb = await upload("anon-b", b.draftId, img);
    const [ra, rb] = await Promise.all([
      H.submitClaim(req({ draftId: a.draftId, form: form([receipt("r1", [{ slotId: sa }], { merchant: "A Mart" })]) }, "anon-a", "198.51.100.1")),
      H.submitClaim(req({ draftId: b.draftId, form: form([receipt("r1", [{ slotId: sb }], { merchant: "B Mart" })]) }, "anon-b", "198.51.100.2")),
    ]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    expect((await db.collection("claims").get()).size).toBe(1);
  });

  it("rejects the same file on two cards of one claim", async () => {
    const { draftId } = await verifiedDraft("anon-1", "e@example.com");
    const slotId = await upload("anon-1", draftId, await jpeg(12));
    const f = form([receipt("r1", [{ slotId }]), receipt("r2", [{ slotId }], { receiptAmount: "5", allocations: [{ itemCode: "10.102", description: "x", amount: "5" }] })]);
    expect(await errReason(H.submitClaim(req({ draftId, form: f }, "anon-1")))).toBe("form_invalid");
  });
});

describe("colorKeep from an older screen (6.11, 1.14 Q46)", () => {
  it("is still accepted but ignored: the archive copy is greyscale and the flag is not kept", async () => {
    const { draftId } = await verifiedDraft("anon-1", "color@example.com");
    const s1 = await upload("anon-1", draftId, await jpeg(70, 300, 200));
    const res: any = await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: s1, colorKeep: true } as any])]) }));
    expect(res.ok).toBe(true);
    const files = await db.collection(`claims/${res.claimId}/files`).get();
    expect(files.size).toBe(1);
    expect(files.docs[0].get("imgprocMode")).toBe("gray");
    expect(JSON.stringify((await db.doc(`claims/${res.claimId}`).get()).data())).not.toContain("colorKeep");
  });
});

describe("checkDraftDuplicates", () => {
  it("compares only cards of the same draft (file hash, date+amount+merchant incl. [상호 없음])", async () => {
    await submitSimple("anon-0", "other@example.com", 20); // another claim with Costco 2026-11-15 $120 — must not show up
    const { draftId } = await verifiedDraft("anon-1", "f@example.com");
    const h = "a".repeat(64);
    const r = await H.checkDraftDuplicates(
      req({
        draftId,
        receipts: [
          { receiptId: "r1", receiptDate: "2026-11-15", merchant: "COSTCO #123", receiptAmount: "120", fileHashes: [h] },
          { receiptId: "r2", receiptDate: "2026-11-15", merchant: null, noMerchant: true, receiptAmount: "120.00", fileHashes: ["b".repeat(64)] },
          { receiptId: "r3", receiptDate: "2026-11-16", merchant: "Costco Wholesale", receiptAmount: "1", fileHashes: [h] },
          { receiptId: "r4", receiptDate: "2026-11-15", merchant: "Costco Wholesale", receiptAmount: "120", fileHashes: [] },
        ],
      }, "anon-1"),
    );
    const by = (rid: string) => r.conflicts.filter((c) => c.receiptId === rid).map((c) => `${c.kind}:${c.withReceiptIds.sort().join(",")}`);
    expect(by("r1")).toEqual(["same_file_in_claim:r3", "same_info_in_claim:r2"]);
    expect(by("r2")).toEqual(["same_info_in_claim:r1,r4"]);
    expect(by("r4")).toEqual(["same_info_in_claim:r2"]); // WHOLESALE is kept: differs from COSTCO
  });
});
