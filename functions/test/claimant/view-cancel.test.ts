import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken, verifyToken } from "../../src/lib/links";
import { fake } from "./fakes";
import { H, errReason, latestCode, req, seedOrg, submitSimple, verifiedDraft } from "./util";
import { isExempt } from "../../src/claimant/decisions";
import { purposesFor } from "../../src/claimant/links";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});

const token = (p: string, c: string, v = 1, r?: number) => signToken({ p, c, v, ...(r ? { r } : {}), exp: expIn(100) });

async function submitted(email = "hong@example.com", seed = 1) {
  const { res } = await submitSimple("anon-1", email, seed);
  if (!res.ok) throw new Error("submit failed");
  return res.claimId;
}

async function reject(claimId: string) {
  await db.doc(`claims/${claimId}`).update({
    status: "rejected",
    assignee: null,
    currentAssigneeIds: [],
    rejection: { stage: "chair", accountId: "evangelism-chair", authUid: "u", holderRound: 1, holderName: "이위원장", reason: "금액 확인 필요", at: Timestamp.now() },
  });
  await db.collection(`claims/${claimId}/events`).add({ type: "rejected", round: 1, stage: "chair", actor: { accountId: "evangelism-chair", authUid: "u", holderRound: 1, holderName: "이위원장" }, reason: "금액 확인 필요", fromStatus: "chair_review", toStatus: "rejected", at: Timestamp.now() });
}

describe("getMyClaim", () => {
  it("shows the claimant's own claim by view token; buttons only when allowed; checks link version and purpose", async () => {
    const claimId = await submitted();
    const v = await H.getMyClaim(req({ token: token("view", claimId) }));
    expect(v).toMatchObject({ claimNo: "2026-0001", status: "dept_review", totalCents: 12000, departmentName: "새생명전도부" });
    expect(v.actions).toMatchObject({ canRevise: true, editToken: expect.any(String), cancelToken: expect.any(String), depositToken: null });
    expect(v.timeline.map((t) => t.type)).toEqual(["submitted"]);
    expect(v.entries[0].files[0].contentType).toBe("image/jpeg");

    await reject(claimId);
    const r = await H.getMyClaim(req({ token: token("view", claimId) }));
    expect(r.rejection).toMatchObject({ stage: "chair", reason: "금액 확인 필요" });
    expect(r.timeline.at(-1)).toMatchObject({ type: "rejected", name: "이위원장", reason: "금액 확인 필요" });
    expect(verifyToken<any>(r.actions.editToken!, "edit")).toMatchObject({ c: claimId, v: 1, r: 1 });
    expect(verifyToken<any>(r.actions.cancelToken!, "cancel")).toMatchObject({ c: claimId, r: 1 });

    expect(await errReason(H.getMyClaim(req({ token: token("edit", claimId, 1, 1) })))).toBe("link_invalid");
    expect(await errReason(H.getMyClaim(req({ token: token("view", claimId, 2) })))).toBe("link_revoked");
    expect(await errReason(H.getMyClaim(req({ token: "garbage.token" })))).toBe("link_invalid");
  });

  it("rejects every link 180 days after the claim ended", async () => {
    const claimId = await submitted();
    const old = Timestamp.fromMillis(Date.now() - 181 * 86400_000);
    await db.doc(`claims/${claimId}`).update({ status: "cancelled", cancelled: { by: "claimant", reason: "", at: old } });
    expect(await errReason(H.getMyClaim(req({ token: token("view", claimId) })))).toBe("link_expired");
  });
});

describe("cancelClaim", () => {
  it("cancels a department assignment without notifying any previous approver and decrements its counter", async () => {
    const claimId = await submitted();
    const assignee = db.doc("users/new-life-evangelism");
    await assignee.set({ openAssignments: 1 });
    const cancelToken = token("cancel", claimId, 1, 1);
    const { draftId } = await H.startClaimCancel(req({ token: cancelToken }, "anon-9"));
    await H.sendClaimantEmailCode(req({ draftId }, "anon-9"));
    await H.verifyClaimantEmail(req({ draftId, code: await latestCode("hong@example.com") }, "anon-9"));
    await expect(H.cancelClaim(req({ token: cancelToken, draftId }, "anon-9"))).resolves.toMatchObject({ cancelled: true });
    expect((await assignee.get()).data()!.openAssignments).toBe(0);
    expect((await db.collection("mailEvents").where("type", "==", "approved_claim_withdrawn").get()).size).toBe(0);
    expect(await errReason(H.startClaimCancel(req({ token: cancelToken }, "anon-9")))).toBe("link_revoked");
  });

  it("notifies the recorded department approver once when cancelling from the admin queue", async () => {
    const claimId = await submitted();
    const claim = db.doc(`claims/${claimId}`);
    const cancelToken = token("cancel", claimId, 1, 1);
    const { draftId } = await H.startClaimCancel(req({ token: cancelToken }, "anon-9"));
    await H.sendClaimantEmailCode(req({ draftId }, "anon-9"));
    await H.verifyClaimantEmail(req({ draftId, code: await latestCode("hong@example.com") }, "anon-9"));
    const chair = db.doc("users/evangelism-chair");
    await chair.set({ openAssignments: 0 });
    await claim.update({ status: "chair_review", "assignee.stage": "chair", "assignee.role": "admin_queue", "assignee.accountId": null,
      "approvals.dept": { accountId: chair.id, holderRound: 3, authUid: "staff", holderName: "위원장", via: "reassign", at: Timestamp.now() } });
    const cancelRequest = req({ token: cancelToken, draftId }, "anon-9");
    const result = await H.cancelClaim(cancelRequest);
    await expect(H.cancelClaim(cancelRequest)).resolves.toEqual(result);
    expect((await chair.get()).data()!.openAssignments).toBe(0);
    const notices = await db.collection("mailEvents").where("type", "==", "approved_claim_withdrawn").get();
    expect(notices.size).toBe(1);
    expect(notices.docs[0].data()).toMatchObject({ to: [{ kind: "account", accountId: chair.id, holderRound: 3 }], data: { round: 1, restoreNo: 0 } });
  });

  it("refuses to cancel if the claim reached finance after email confirmation", async () => {
    const claimId = await submitted();
    const cancelToken = token("cancel", claimId, 1, 1);
    const { draftId } = await H.startClaimCancel(req({ token: cancelToken }, "anon-9"));
    await H.sendClaimantEmailCode(req({ draftId }, "anon-9"));
    await H.verifyClaimantEmail(req({ draftId, code: await latestCode("hong@example.com") }, "anon-9"));
    await db.doc(`claims/${claimId}`).update({ status: "finance_review" });
    expect(await errReason(H.cancelClaim(req({ token: cancelToken, draftId }, "anon-9")))).toBe("claim_changed");
    expect(await errReason(H.startClaimCancel(req({ token: cancelToken }, "anon-9")))).toBe("claim_changed");
    const view = await H.getMyClaim(req({ token: token("view", claimId) }));
    expect(view.actions).toMatchObject({ canRevise: false, editToken: null, cancelToken: null });
    expect(fake.releaseCalls).toHaveLength(0);
  });

  it("cancels a rejected claim after email re-check: releases reservations, bumps linkVersion, mails the claimant", async () => {
    const claimId = await submitted();
    await reject(claimId);
    const s = await H.startClaimCancel(req({ token: token("cancel", claimId, 1, 1) }, "anon-9"));
    const cancelToken = token("cancel", claimId, 1, 1);
    expect(await errReason(H.cancelClaim(req({ token: cancelToken, draftId: s.draftId }, "anon-9")))).toBe("email_not_verified");
    await H.sendClaimantEmailCode(req({ draftId: s.draftId }, "anon-9"));
    await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("hong@example.com") }, "anon-9"));
    expect(await errReason(H.cancelClaim(req({ token: cancelToken, draftId: s.draftId }, "anon-other")))).toBe("draft_not_owned");

    expect(await H.cancelClaim(req({ token: cancelToken, draftId: s.draftId, reason: "  다시 새로 청구하겠습니다 " }, "anon-9"))).toEqual({ cancelled: true, claimNo: "2026-0001", status: "cancelled" });
    const c = (await db.doc(`claims/${claimId}`).get()).data()!;
    expect(c).toMatchObject({ status: "cancelled", linkVersion: 2, currentAssigneeIds: [], cancelled: { by: "claimant", reason: "다시 새로 청구하겠습니다" } });
    expect(fake.releaseCalls).toEqual([claimId]);
    const mail = (await db.collection("mailEvents").where("type", "==", "claim_cancelled").get()).docs.map((d) => d.data());
    expect(mail).toHaveLength(1);
    expect(mail[0].data).toMatchObject({ claimNo: "2026-0001", by: "claimant" });
    // Idempotent re-call, and old links are now invalid.
    expect(await H.cancelClaim(req({ token: cancelToken, draftId: s.draftId }, "anon-9"))).toEqual({ cancelled: true, claimNo: "2026-0001", status: "cancelled" });
    expect(fake.releaseCalls).toHaveLength(1);
    expect(await errReason(H.getMyClaim(req({ token: token("view", claimId, 1) })))).toBe("link_revoked");
    expect((await H.getMyClaim(req({ token: token("view", claimId, 2) }))).status).toBe("cancelled");
  });
});

describe("requestClaimLinks", () => {
  it("sends links for what can be done now to the verified email only, with the same answer every time", async () => {
    const a = await submitted("hong@example.com", 1);
    const b = await submitSimple("anon-1", "hong@example.com", 2, { receiptDate: "2026-11-02" });
    const bId = (b.res as any).claimId;
    await reject(bId);
    await db.doc(`claims/${bId}`).update({ round: 10 });
    await submitSimple("anon-3", "someone@example.com", 3, { receiptDate: "2026-11-03" });

    const { draftId } = await verifiedDraft("anon-5", "HONG@example.com");
    expect(await H.requestClaimLinks(req({ draftId }, "anon-5", "198.51.100.9"))).toEqual({ requested: true });
    const ev = (await db.collection("mailEvents").where("type", "==", "deposit_links_resend").get()).docs.map((d) => d.data());
    expect(ev).toHaveLength(1);
    expect(ev[0].to).toEqual([{ kind: "claimant", email: "HONG@example.com" }]);
    expect(ev[0].data.items).toEqual([
      { claimId: a, claimNo: "2026-0001", purposes: ["view", "edit", "cancel"] },
      { claimId: bId, claimNo: "2026-0002", purposes: ["view", "cancel"] }, // 10th round rejected: no edit link
    ]);
    for (let i = 0; i < 3; i++) expect(await H.requestClaimLinks(req({ draftId }, "anon-5", "198.51.100.9"))).toEqual({ requested: true });
    expect((await db.collection("mailEvents").where("type", "==", "deposit_links_resend").get()).size).toBe(3); // 1h 3 per email/IP

    const { draftId: unverified } = await H.createDraft(req({}, "anon-6"));
    expect(await errReason(H.requestClaimLinks(req({ draftId: unverified }, "anon-6")))).toBe("email_not_verified");
  });

  it("purposes follow one rule for every state", () => {
    expect(purposesFor({ status: "rejected", round: 3, paymentId: null })).toEqual(["view", "edit", "cancel"]);
    expect(purposesFor({ status: "rejected", round: 10, paymentId: null })).toEqual(["view", "cancel"]);
    expect(purposesFor({ status: "check_sent", round: 1, paymentId: "p1" })).toEqual(["view", "deposit"]);
    expect(purposesFor({ status: "finance_review", round: 1, paymentId: null })).toEqual(["view"]);
  });
});

describe("duplicate-rejection exemption rule", () => {
  const form = (ex: Record<string, string | null>) =>
    ({ receipts: Object.entries(ex).map(([receiptId, exceptionReason]) => ({ receiptId, exceptionReason })) }) as any;
  const draft = (sameInfoCards: string[], exceptions: Record<string, string | null>) =>
    ({ lastDecision: { key: "k", restSig: "R", exceptions, sameInfoCards } }) as any;

  it("is exempt only when reasons were added to previously ②-rejected cards and nothing else changed", () => {
    const prev = draft(["r1"], { r1: null, r2: null });
    // Reason added to r1 but r1 still conflicts in-claim with r2 (which has no reason): charged.
    expect(isExempt(prev, form({ r1: "다른 거래입니다 확인", r2: null }), "R", [{ receiptId: "r2", kind: "same_info_in_claim" }])).toBe(false);
    // Reason added to r1; only cards with reasons remain in conflict: exempt.
    expect(isExempt(prev, form({ r1: "다른 거래입니다 확인", r2: null }), "R", [{ receiptId: "r1", kind: "same_info_in_claim" }])).toBe(true);
    // Something else changed (different restSig): charged.
    expect(isExempt(prev, form({ r1: "다른 거래입니다 확인", r2: null }), "OTHER", [{ receiptId: "r1", kind: "same_info" }])).toBe(false);
    // Same-file rejections are always charged.
    expect(isExempt(prev, form({ r1: "다른 거래입니다 확인", r2: null }), "R", [{ receiptId: "r1", kind: "same_file" }])).toBe(false);
    // Reason added to a card that was not ②-rejected before: charged.
    expect(isExempt(prev, form({ r1: null, r2: "다른 거래입니다 확인" }), "R", [{ receiptId: "r2", kind: "same_info" }])).toBe(false);
  });
});
