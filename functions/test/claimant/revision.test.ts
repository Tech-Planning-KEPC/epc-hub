import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/claims/routing", async () => (await import("./fakes")).routingModule);
vi.mock("../../src/duplicates/reserve", async () => (await import("./fakes")).reserveModule);
vi.mock("../../src/payments/eligibility", async () => (await import("./fakes")).eligibilityModule);

import { resetEmulators } from "../helpers";
import { bucket, db, Timestamp } from "../../src/lib/firebase";
import { expIn, signToken } from "../../src/lib/links";
import { fake } from "./fakes";
import { H, errReason, form, jpeg, latestCode, receipt, req, seedOrg, submitSimple, upload, verifiedDraft } from "./util";

beforeEach(async () => {
  await resetEmulators();
  fake.reset();
  await bucket().deleteFiles({ force: true }).catch(() => undefined);
  await seedOrg();
});

const token = (p: string, c: string, v = 1, r?: number) => signToken({ p, c, v, ...(r ? { r } : {}), exp: expIn(100) });

async function rejectClaim(claimId: string, reason = "영수증이 흐립니다") {
  const c = (await db.doc(`claims/${claimId}`).get()).data()!;
  await db.doc(`claims/${claimId}`).update({
    status: "rejected",
    assignee: null,
    currentAssigneeIds: [],
    approvals: { dept: null, chair: null, finance: null },
    rejection: { stage: "dept", accountId: "new-life-evangelism", authUid: "u1", holderRound: 1, holderName: "김부장", reason, at: Timestamp.now() },
  });
  return c.round as number;
}

/** Submit a two-receipt claim and reject it. */
async function rejectedClaim(uid = "anon-1", email = "hong@example.com") {
  const { draftId, deviceSecret } = await verifiedDraft(uid, email);
  const a = await upload(uid, draftId, await jpeg(31));
  const b = await upload(uid, draftId, await jpeg(32));
  const res: any = await H.submitClaim(
    req({
      draftId,
      form: form([
        receipt("r1", [{ slotId: a }]),
        receipt("r2", [{ slotId: b }], { merchant: "Ranch 99", receiptAmount: "30", allocations: [{ itemCode: "10.103", description: "전도지", amount: "30" }] }),
      ]),
    }, uid),
  );
  if (!res.ok) throw new Error(JSON.stringify(res));
  await rejectClaim(res.claimId);
  return { claimId: res.claimId as string, deviceSecret };
}

async function startVerified(claimId: string, uid: string, round = 1) {
  const s = await H.startClaimRevision(req({ token: token("edit", claimId, 1, round) }, uid));
  await H.sendClaimantEmailCode(req({ draftId: s.draftId }, uid));
  await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("hong@example.com") }, uid));
  return s;
}

describe("revision while awaiting approval", () => {
  async function pendingClaim() {
    const { res } = await submitSimple("anon-1", "hong@example.com");
    if (!res.ok) throw new Error("Submit failed");
    const ref = db.doc(`claims/${res.claimId}`);
    const fileId = (await ref.get()).data()!.entries[0].fileIds[0] as string;
    return { claimId: res.claimId, ref, fileId };
  }

  it("requires a fresh confirmation if the department approval is committed while editing", async () => {
    const { claimId, ref, fileId } = await pendingClaim();
    const { draftId } = await startVerified(claimId, "anon-2");
    const approval = { accountId: "literature", authUid: "staff", holderRound: 3, holderName: "부장", via: "redirect", at: Timestamp.now() };
    const chair = db.doc("users/evangelism-chair");
    await chair.set({ openAssignments: 1 });
    await ref.update({ status: "chair_review", "approvals.dept": approval, "assignee.stage": "chair", "assignee.accountId": chair.id });
    const input = { draftId, form: form([receipt("r1", [{ fileId }])]) };
    const ask = await H.resubmitClaim(req(input, "anon-2")).catch((error: { details: Record<string, unknown> }) => error.details);
    expect(ask).toMatchObject({ reason: "claim_approved_meanwhile", confirmation: expect.any(String) });
    expect((await ref.get()).data()).toMatchObject({ status: "chair_review", round: 1 });
    expect(await errReason(H.resubmitClaim(req({ ...input, confirmation: "invalid" }, "anon-2")))).toBe("claim_approved_meanwhile");
    const confirmed = { ...input, confirmation: (ask as { confirmation: string }).confirmation };
    const result = await H.resubmitClaim(req(confirmed, "anon-2"));
    expect(result).toMatchObject({ ok: true, claimId, round: 2 });
    await expect(H.resubmitClaim(req(confirmed, "anon-2"))).resolves.toEqual(result);
    expect((await chair.get()).data()!.openAssignments).toBe(0);
    expect((await ref.collection("rounds").doc("1").get()).data()).toMatchObject({ approvals: { dept: approval }, assignments: expect.arrayContaining([{ stage: "dept", accountId: "literature", via: "redirect", since: approval.at }]) });
    const notice = await db.collection("mailEvents").where("type", "==", "approved_claim_resubmitted").get();
    expect(notice.size).toBe(1);
    expect(notice.docs[0].data()).toMatchObject({ claimId, to: [{ kind: "account", accountId: "literature", holderRound: 3 }], data: { round: 1 } });
  });

  it("reports the current rejection reason on submit and accepts confirmation for that rejection", async () => {
    const { claimId, ref, fileId } = await pendingClaim();
    const { draftId } = await startVerified(claimId, "anon-2");
    await rejectClaim(claimId, "영수증 금액을 확인해 주세요");
    const input = { draftId, form: form([receipt("r1", [{ fileId }])]) };
    const ask = await H.resubmitClaim(req(input, "anon-2")).catch((error: { details: Record<string, unknown> }) => error.details);
    expect(ask).toMatchObject({ reason: "claim_rejected_meanwhile", reasonText: "영수증 금액을 확인해 주세요", confirmation: expect.any(String) });
    expect((await ref.get()).data()).toMatchObject({ status: "rejected", round: 1 });
    await expect(H.resubmitClaim(req({ ...input, confirmation: (ask as { confirmation: string }).confirmation }, "anon-2"))).resolves.toMatchObject({ ok: true, round: 2 });
  });

  it.each(["finance_review", "link_rotation"])("rejects edit reads and resubmission after %s", async (change) => {
    const { claimId, ref, fileId } = await pendingClaim();
    const { draftId } = await startVerified(claimId, "anon-2");
    const reservationCount = fake.reserveCalls.length;
    await ref.update(change === "finance_review" ? { status: change } : { linkVersion: 2 });
    expect(await errReason(H.getClaimForEdit(req({ draftId }, "anon-2")))).toBe("revision_stale");
    expect(await errReason(H.getMyReceiptUrl(req({ draftId, fileId }, "anon-2")))).toBe("revision_stale");
    expect(await errReason(H.resubmitClaim(req({ draftId, form: form([receipt("r1", [{ fileId }])]) }, "anon-2")))).toBe("revision_stale");
    expect(fake.reserveCalls).toHaveLength(reservationCount);
    expect((await ref.get()).data()!.round).toBe(1);
  });
});

describe("revision and resubmit", () => {
  it("revises a rejected claim: rounds snapshot, kept/removed/new files, new routing and viewers, round+1", async () => {
    const { claimId } = await rejectedClaim();
    const before = (await db.doc(`claims/${claimId}`).get()).data()!;
    const [fileA, fileB] = [before.entries[0].fileIds[0], before.entries[1].fileIds[0]];

    const s = await H.startClaimRevision(req({ token: token("edit", claimId, 1, 1) }, "anon-2"));
    expect(s.maskedEmail).toBe("ho**@example.com");
    expect(await errReason(H.getClaimForEdit(req({ draftId: s.draftId }, "anon-2")))).toBe("email_not_verified");
    await H.sendClaimantEmailCode(req({ draftId: s.draftId, email: "attacker@example.com" }, "anon-2")); // email is fixed to the claim's
    await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("hong@example.com") }, "anon-2"));

    const edit = await H.getClaimForEdit(req({ draftId: s.draftId }, "anon-2"));
    expect(edit.rejection?.reason).toBe("영수증이 흐립니다");
    expect(edit.claimant.phone).toBe("408-555-1234");
    expect(edit.keptFileIds.sort()).toEqual([fileA, fileB].sort());

    // Remove receipt r2's file from the round (file stays), add a new receipt with a new file, change department.
    await H.updateRevisionFiles(req({ draftId: s.draftId, keptFileIds: [fileA] }, "anon-2"));
    const c = await upload("anon-2", s.draftId, await jpeg(33));
    fake.blocked = true; // Q26: the deposit block does not apply to resubmission
    const res: any = await H.resubmitClaim(
      req({
        draftId: s.draftId,
        form: form(
          [
            receipt("r1", [{ fileId: fileA }], { allocations: [{ itemCode: "10.201", description: "교재", amount: "120" }] }),
            receipt("r3", [{ slotId: c }], { merchant: "Target", receiptAmount: "15", allocations: [{ itemCode: "10.201", description: "교재", amount: "15" }] }),
          ],
          { departmentCode: "10.2" },
        ),
      }, "anon-2"),
    );
    expect(res).toMatchObject({ ok: true, claimId, round: 2 });

    const after = (await db.doc(`claims/${claimId}`).get()).data()!;
    expect(after).toMatchObject({
      status: "dept_review",
      round: 2,
      departmentCode: "10.2",
      departmentName: "훈련지원부",
      totalCents: 13500,
      rejection: null,
      approvals: { dept: null, chair: null, finance: null },
      viewerIds: ["training-support", "10-chair"],
      currentAssigneeIds: ["training-support"],
      duplicateScan: { round: 2, status: "pending" },
      revisionDraftId: null,
    });
    expect(after.claimant.email).toBe("hong@example.com");
    expect(after.usedItemCodes.sort()).toEqual(["10.102", "10.103", "10.201"]);

    const r1 = (await db.doc(`claims/${claimId}/rounds/1`).get()).data()!;
    expect(r1.entries.map((e: any) => e.receiptId)).toEqual(["r1", "r2"]);
    expect(r1.viewerIds).toEqual(before.viewerIds);
    expect(r1.rejection.reason).toBe("영수증이 흐립니다");
    expect(r1.departmentCode).toBe("10.1");
    expect((await db.doc(`claims/${claimId}/rounds/1/private/contact`).get()).data()!.claimantPhone).toBe("408-555-1234");

    // Removed file is never deleted; the new file belongs to round 2.
    expect((await db.doc(`claims/${claimId}/files/${fileB}`).get()).exists).toBe(true);
    const newFile = (await db.doc(`claims/${claimId}/files/${after.entries[1].fileIds[0]}`).get()).data()!;
    expect(newFile.addedInRound).toBe(2);
    // usedCount only for codes used for the first time in this claim.
    expect((await db.doc("itemCodes/10.201").get()).data()!.usedCount).toBe(1);
    expect((await db.doc("itemCodes/10.102").get()).data()!.usedCount).toBe(1);

    const events = (await db.collection(`claims/${claimId}/events`).get()).docs.map((d) => d.data());
    expect(events.find((e) => e.type === "resubmitted")).toMatchObject({ round: 2, fromStatus: "rejected", toStatus: "dept_review" });
    expect(fake.reserveCalls.at(-1)).toMatchObject({ mode: "resubmit", round: 2 });
    expect(fake.routingCalls.at(-1)).toMatchObject({ isResubmit: true, round: 2, departmentCode: "10.2" });
    expect(fake.scanCalls).toEqual([]);
    expect((await db.doc(`scanJobs/${claimId}_2`).get()).data()).toMatchObject({ kind: "scan", claimId, round: 2, attempts: 0, status: "queued" });

    // Same draft again: one processing only.
    const again: any = await H.resubmitClaim(req({ draftId: s.draftId, form: form([receipt("r1", [{ fileId: fileA }])]) }, "anon-2"));
    expect(again).toMatchObject({ ok: true, round: 2 });
    expect((await db.doc(`claims/${claimId}`).get()).data()!.round).toBe(2);

    // Rejected again at round 2: the round-1 edit link no longer works.
    await rejectClaim(claimId);
    expect(await errReason(H.startClaimRevision(req({ token: token("edit", claimId, 1, 1) }, "anon-2")))).toBe("link_round_mismatch");
  });

  it("a newer revision draft replaces the previous one", async () => {
    const { claimId } = await rejectedClaim();
    const first = await startVerified(claimId, "anon-2");
    const second = await startVerified(claimId, "anon-3");
    const fileA = (await db.doc(`claims/${claimId}`).get()).data()!.entries[0].fileIds[0];
    expect(await errReason(H.resubmitClaim(req({ draftId: first.draftId, form: form([receipt("r1", [{ fileId: fileA }])]) }, "anon-2")))).toBe(
      "draft_replaced",
    );
    const ok: any = await H.resubmitClaim(req({ draftId: second.draftId, form: form([receipt("r1", [{ fileId: fileA }])]) }, "anon-3"));
    expect(ok.ok).toBe(true);
  });

  it("enforces the 10-round limit and flags the last chance after the 9th rejection", async () => {
    const { claimId } = await rejectedClaim();
    await db.doc(`claims/${claimId}`).update({ round: 9 });
    const s = await H.startClaimRevision(req({ token: token("edit", claimId, 1, 9) }, "anon-2"));
    expect(s.lastChance).toBe(true);
    await db.doc(`claims/${claimId}`).update({ round: 10 });
    expect(await errReason(H.startClaimRevision(req({ token: token("edit", claimId, 1, 10) }, "anon-2")))).toBe("revision_limit_reached");
  });

  it("a remembered device never verifies a revision (always a fresh code, 10.3 1.16) and a revision code issues no device", async () => {
    const { claimId, deviceSecret } = await rejectedClaim("anon-1", "hong@example.com");
    expect(deviceSecret).toBeTruthy();
    const fileA = (await db.doc(`claims/${claimId}`).get()).data()!.entries[0].fileIds[0];
    const s = await H.startClaimRevision(req({ token: token("edit", claimId, 1, 1) }, "anon-1"));
    expect(await errReason(H.verifyClaimantEmail(req({ draftId: s.draftId, deviceSecret: deviceSecret! }, "anon-1")))).toBe("device_not_allowed");
    expect(await errReason(H.getClaimForEdit(req({ draftId: s.draftId }, "anon-1")))).toBe("email_not_verified");
    // A draft marked device-verified (e.g. from before 1.16) is not accepted either.
    await db.doc(`drafts/${s.draftId}`).update({ email: "hong@example.com", emailKey: "hong@example.com", emailVerifiedAt: Timestamp.now(), emailVerifiedBy: "device", verifiedDeviceId: "x" });
    expect(await errReason(H.resubmitClaim(req({ draftId: s.draftId, form: form([receipt("r1", [{ fileId: fileA }])]) }, "anon-1")))).toBe("email_not_verified");
    const before = (await db.collection("verifiedDevices").get()).size;
    await H.sendClaimantEmailCode(req({ draftId: s.draftId }, "anon-1"));
    const v = await H.verifyClaimantEmail(req({ draftId: s.draftId, code: await latestCode("hong@example.com") }, "anon-1"));
    expect(v.deviceSecret).toBeNull();
    expect((await db.collection("verifiedDevices").get()).size).toBe(before);
    const same: any = await H.resubmitClaim(req({ draftId: s.draftId, form: form([receipt("r1", [{ fileId: fileA }])]) }, "anon-1"));
    expect(same.ok).toBe(true);
  });

  it("flags deactivated item codes and refuses them on resubmit; rejects files not kept", async () => {
    const { claimId } = await rejectedClaim();
    await db.doc("itemCodes/10.103").update({ active: false });
    const s = await startVerified(claimId, "anon-2");
    const edit = await H.getClaimForEdit(req({ draftId: s.draftId }, "anon-2"));
    expect(edit.unavailableItemCodes).toEqual(["10.103"]);
    const { entries } = (await db.doc(`claims/${claimId}`).get()).data()!;
    const [fileA, fileB] = [entries[0].fileIds[0], entries[1].fileIds[0]];
    const bad = form([
      receipt("r1", [{ fileId: fileA }]),
      receipt("r2", [{ fileId: fileB }], { merchant: "Ranch 99", receiptAmount: "30", allocations: [{ itemCode: "10.103", description: "전도지", amount: "30" }] }),
    ]);
    expect(await errReason(H.resubmitClaim(req({ draftId: s.draftId, form: bad }, "anon-2")))).toBe("item_unavailable");
    expect((await db.doc(`drafts/${s.draftId}`).get()).data()!.lock).toBeNull();
    await H.updateRevisionFiles(req({ draftId: s.draftId, keptFileIds: [fileA] }, "anon-2"));
    expect(await errReason(H.resubmitClaim(req({ draftId: s.draftId, form: bad }, "anon-2")))).toBe("file_not_kept");
  });
});
