// Own-claim comparison at submit / resubmit (design 6.10 제출 때, 8.2, 14장 본인 중복 확인·나란히 비교) through the
// REAL reservations, routing and eligibility. The own-claim engine is wrapped only to inject a technical failure.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ownCtl = vi.hoisted(() => ({ fail: false }));
vi.mock("../../src/duplicates/own", async (orig) => {
  const real = (await orig()) as typeof import("../../src/duplicates/own");
  return {
    ...real,
    findOwnMatches: (...a: Parameters<typeof real.findOwnMatches>) =>
      ownCtl.fail ? Promise.reject(Object.assign(new Error("FAILED_PRECONDITION: The query requires an index"), { code: 9 })) : real.findOwnMatches(...a),
  };
});

import { resetEmulators, seedActiveAccount } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { metaKeyOf } from "../../src/duplicates/keys";
import { validateForm } from "../../src/claimant/form";
import { H, form, jpeg, latestCode, receipt, req, seedOrg, upload, verifiedDraft } from "./util";

beforeEach(async () => {
  await resetEmulators();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
  await seedActiveAccount("new-life-evangelism", "dept", "10.1");
  await seedActiveAccount("evangelism-chair", "chair", "10");
  ownCtl.fail = false;
  await gate(true);
});
afterEach(() => vi.restoreAllMocks());

const gate = (on: boolean) => db.doc("settings/features").set({ ownDuplicateCheck: on });
const REASON = "같은 영수증의 나머지 금액을 다른 부서에 청구합니다";
let seed = 100;

async function submit(uid: string, email: string, over: Parameters<typeof receipt>[2] = {}, extra: Record<string, unknown> = {}) {
  const { draftId } = await verifiedDraft(uid, email);
  const slotId = await upload(uid, draftId, await jpeg(seed++));
  const res: any = await H.submitClaim(req({ draftId, form: form([{ ...receipt("r1", [{ slotId }], over), ...extra } as any]) }, uid));
  return { draftId, slotId, res };
}
const claimOf = async (id: string) => (await db.doc(`claims/${id}`).get()).data()!;
const refsOf = async (id: string, round: number) => (await db.doc(`claims/${id}/duplicateRefs/${round}`).get()).data();

describe("submit: own-claim comparison (6.10 제출 때)", () => {
  it("same-email strong match: needs a reason (6.8 ②), duplicateAck reason is the exception reason, refs + warnings in the same commit", async () => {
    const a = await submit("anon-1", "me@example.com");
    expect(a.res.ok).toBe(true);
    const A = await claimOf(a.res.claimId);
    const member = (await db.doc(`receiptMetaKeys/${metaKeyOf("2026-11-15", 12000)}/members/${a.res.claimId}_r1`).get()).data()!;
    expect(member.claimantEmailKey).toBe("me@example.com");

    // Same date/amount/merchant, partial claim, different photo: rejected without a reason, as before.
    const partial = { allocations: [{ itemCode: "10.102", description: "나머지", amount: "50.00" }], partialReason: "나머지 금액만 청구" };
    const b1 = await submit("anon-2", "Me@Example.com", partial);
    expect(b1.res).toMatchObject({ ok: false, reason: "duplicate", conflicts: [{ receiptId: "r1", kind: "same_info" }] });

    // [계속 청구] reason (duplicateAck) only; the kind from the screen is not trusted (sent as own_weak here).
    const b = await submit("anon-2", "me@example.com", partial, { duplicateAck: { kind: "own_weak", reason: REASON } });
    expect(b.res.ok).toBe(true);
    const B = await claimOf(b.res.claimId);
    expect(B.entries[0].duplicateException).toEqual({ reason: REASON });
    expect(B.ownDupCheck).toEqual({ round: 1, status: "done" });
    const own = B.duplicateWarnings.find((w: any) => w.kind.startsWith("own_"));
    expect(own).toMatchObject({ receiptId: "r1", kind: "own_strong", reason: REASON, prevClaimNo: A.claimNo });
    expect(own.prevSubmittedAt.toMillis()).toBe(A.submittedAt.toMillis());

    const refs = (await refsOf(b.res.claimId, 1))!;
    expect(refs).toMatchObject({ claimId: b.res.claimId, round: 1, claimantEmailKey: "me@example.com", status: "done" });
    const fileA = A.entries[0].fileIds[0];
    const genA = (await db.doc(`claims/${a.res.claimId}/files/${fileA}`).get()).get("generation");
    expect(refs.receipts.r1.refs).toEqual([
      {
        strength: "strong",
        prevClaimId: a.res.claimId,
        prevRound: 1,
        prevReceiptId: "r1",
        prevFileIds: [fileA],
        prevFileGenerations: [String(genA)],
        prevClaimedCents: 12000,
      },
    ]);
  });

  it("weak match ([상호 없음]) is recorded as own_weak without generations", async () => {
    const a = await submit("anon-1", "me@example.com", { merchant: null, noMerchant: true });
    const b = await submit("anon-2", "me@example.com", {}, { duplicateAck: { kind: "own_weak", reason: REASON } });
    expect(b.res.ok).toBe(true);
    const refs = (await refsOf(b.res.claimId, 1))!;
    expect(refs.receipts.r1.refs).toEqual([expect.objectContaining({ strength: "weak", prevClaimId: a.res.claimId, prevFileGenerations: [null] })]);
    expect((await claimOf(b.res.claimId)).duplicateWarnings).toContainEqual(expect.objectContaining({ kind: "own_weak" }));
  });

  it("another person's matching claim is never an own ref (6.8 ② stays as before)", async () => {
    await submit("anon-1", "someone@example.com");
    const b = await submit("anon-2", "me@example.com", { exceptionReason: REASON });
    expect(b.res.ok).toBe(true);
    const refs = (await refsOf(b.res.claimId, 1))!;
    expect(refs.receipts).toEqual({});
    const B = await claimOf(b.res.claimId);
    expect(B.duplicateWarnings.map((w: any) => w.kind)).toEqual(["override"]);
  });

  it("the same file stays refused even with a reason (6.8 ①)", async () => {
    const { draftId } = await verifiedDraft("anon-1", "me@example.com");
    const img = await jpeg(7);
    const s1 = await upload("anon-1", draftId, img);
    expect(((await H.submitClaim(req({ draftId, form: form([receipt("r1", [{ slotId: s1 }])]) }, "anon-1"))) as any).ok).toBe(true);
    const d2 = (await verifiedDraft("anon-2", "me@example.com")).draftId;
    const s2 = await upload("anon-2", d2, img);
    const res: any = await H.submitClaim(
      req({ draftId: d2, form: form([{ ...receipt("r1", [{ slotId: s2 }]), duplicateAck: { kind: "own_strong", reason: REASON } } as any]) }, "anon-2"),
    );
    expect(res).toMatchObject({ ok: false, reason: "duplicate" });
    expect(res.conflicts).toContainEqual({ receiptId: "r1", kind: "same_file" });
  });

  it("gate off: no own comparison, 6.8 submit unchanged", async () => {
    await gate(false);
    await submit("anon-1", "me@example.com");
    const b1 = await submit("anon-2", "me@example.com");
    expect(b1.res).toMatchObject({ ok: false, reason: "duplicate" });
    const b = await submit("anon-2", "me@example.com", { exceptionReason: REASON });
    expect(b.res.ok).toBe(true);
    expect(await refsOf(b.res.claimId, 1)).toBeUndefined();
    expect((await claimOf(b.res.claimId)).ownDupCheck).toEqual({ round: 1, status: "off" });
  });

  it("own comparison failure (e.g. missing index): commits again without it and marks the round unchecked", async () => {
    await submit("anon-1", "me@example.com");
    ownCtl.fail = true;
    const b = await submit("anon-2", "me@example.com", { exceptionReason: REASON });
    expect(b.res.ok).toBe(true);
    const B = await claimOf(b.res.claimId);
    expect(B.ownDupCheck).toEqual({ round: 1, status: "unchecked" });
    expect(B.duplicateWarnings.map((w: any) => w.kind)).toEqual(["override"]);
    expect(await refsOf(b.res.claimId, 1)).toBeUndefined();
    // Exactly one claim and one decision for that draft.
    expect((await db.collection("claims").where("draftId", "==", b.draftId).get()).size).toBe(1);
    // Business checks still run in the recovery commit: without a reason it is still a 6.8 rejection.
    const c = await submit("anon-3", "me@example.com");
    expect(c.res).toMatchObject({ ok: false, reason: "duplicate" });
  });

  it("validateForm: duplicateAck reason becomes the exception reason; an explicit exceptionReason wins", () => {
    const base = receipt("r1", [{ slotId: "s_abcdefghij" }]);
    expect(validateForm(form([{ ...base, duplicateAck: { kind: "own_strong", reason: REASON } } as any])).receipts[0].exceptionReason).toBe(REASON);
    expect(
      validateForm(form([{ ...base, exceptionReason: "다른 영수증이라는 이유입니다", duplicateAck: { kind: "own_strong", reason: REASON } } as any])).receipts[0].exceptionReason,
    ).toBe("다른 영수증이라는 이유입니다");
    expect(() => validateForm(form([{ ...base, duplicateAck: { kind: "own_strong", reason: "짧음" } } as any]))).toThrow();
  });
});

describe("resubmit: own members excluded, new round refs", () => {
  const token = (c: string, r = 1) => signToken({ p: "edit", c, v: 1, r, exp: expIn(100) });

  async function reject(claimId: string) {
    await db.doc(`claims/${claimId}`).update({
      status: "rejected",
      assignee: null,
      currentAssigneeIds: [],
      rejection: { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "김부장", reason: "다시", at: Timestamp.now() },
    });
  }

  it("does not match itself; refs of the new round point at the other own claim; round 1 refs stay", async () => {
    const a = await submit("anon-1", "me@example.com");
    const b = await submit("anon-2", "me@example.com", {}, { duplicateAck: { kind: "own_strong", reason: REASON } });
    expect(b.res.ok).toBe(true);
    const round1 = await refsOf(b.res.claimId, 1);
    await reject(b.res.claimId);

    const s = await H.startClaimRevision(req({ token: token(b.res.claimId) }, "anon-3"));
    await H.sendClaimantEmailCode(req({ draftId: s.draftId }, "anon-3"));
    await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("me@example.com") }, "anon-3"));
    const B = await claimOf(b.res.claimId);
    const kept = B.entries[0].fileIds[0];
    const res: any = await H.resubmitClaim(
      req({ draftId: s.draftId, form: form([{ ...receipt("r1", [{ fileId: kept }]), duplicateAck: { kind: "own_strong", reason: REASON } } as any]) }, "anon-3"),
    );
    expect(res).toMatchObject({ ok: true, round: 2 });
    const refs2 = (await refsOf(b.res.claimId, 2))!;
    expect(refs2.receipts.r1.refs.map((r: any) => r.prevClaimId)).toEqual([a.res.claimId]);
    expect(await refsOf(b.res.claimId, 1)).toEqual(round1);
    expect((await claimOf(b.res.claimId)).ownDupCheck).toEqual({ round: 2, status: "done" });

    // Resubmitting the FIRST claim alone (after rejection) finds B, never itself.
    await reject(a.res.claimId);
    const s2 = await H.startClaimRevision(req({ token: token(a.res.claimId) }, "anon-4"));
    await H.sendClaimantEmailCode(req({ draftId: s2.draftId }, "anon-4"));
    await H.verifyClaimantEmail(req({ draftId: s2.draftId, code: await latestCode("me@example.com") }, "anon-4"));
    const A = await claimOf(a.res.claimId);
    const r2: any = await H.resubmitClaim(
      req({ draftId: s2.draftId, form: form([{ ...receipt("r1", [{ fileId: A.entries[0].fileIds[0] }]), exceptionReason: REASON }]) }, "anon-4"),
    );
    expect(r2.ok).toBe(true);
    expect((await refsOf(a.res.claimId, 2))!.receipts.r1.refs.map((r: any) => r.prevClaimId)).toEqual([b.res.claimId]);
  });

});
