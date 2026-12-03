// adminReassign / admin queue (Q25) / adminRejectQueued / adminRestoreCancelledClaim (design 6.1, 6.6, 6.7).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { db, Timestamp } from "../../src/lib/firebase";
import { prepareReservations } from "../../src/duplicates/reserve";
import { approveClaimDef, rejectClaimDef } from "../../src/claims/approve";
import {
  adminReassignDef,
  adminRejectQueuedDef,
  adminRestoreCancelledClaimDef,
  adminRotateClaimLinksDef,
  listAdminQueueDef,
} from "../../src/claims/admin";
import { resetEmulators } from "../helpers";
import { as, asAdmin, eventsOf, getClaim, mailEventsOf, makeClaim, openOf, reason, seedOrg } from "./fixtures";

const approve = approveClaimDef.handler;
const reassign = adminReassignDef.handler;
const listQueue = listAdminQueueDef.handler;
const rejectQueued = adminRejectQueuedDef.handler;
const restore = adminRestoreCancelledClaimDef.handler;

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
  const commit = vi.fn();
  vi.mocked(prepareReservations).mockResolvedValue({ ok: true, conflicts: [], warnings: [], commit });
});

describe("adminReassign targets (6.1)", () => {
  it("dept stage: same-committee active leader; other committees refused", async () => {
    const id = await makeClaim("10.1"); // waiting on unregistered leader
    const q = await listQueue(asAdmin(u.admin, {}));
    const item = q.noHandler!.find((i) => i.claimId === id)!;
    expect(item.targets.map((t) => t.accountId).sort()).toEqual(["literature", "training-support"]);
    expect(await reason(reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "new-life-evangelism", toAccountId: "facility", reason: "부장 부재로 재지정" })))).toBe(
      "target_out_of_scope",
    );
    expect(await reason(reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "new-life-evangelism", toAccountId: "evangelism-chair", reason: "부장 부재로 재지정" })))).toBe(
      "other_leader_available",
    );
    expect(await reason(reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "new-life-evangelism", toAccountId: "literature", reason: "짧다" })))).toBe("reason_too_short");
    await reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "new-life-evangelism", toAccountId: "literature", reason: "부장 부재로 재지정" }));
    const c = await getClaim(id);
    expect(c.assignee).toMatchObject({ stage: "dept", accountId: "literature", via: "reassign" });
    expect(c.currentAssigneeIds).toEqual(["literature"]);
    expect(c.viewerIds).toEqual(expect.arrayContaining(["new-life-evangelism", "literature", "evangelism-chair"]));
    expect(await openOf("new-life-evangelism")).toBe(0);
    expect(await openOf("literature")).toBe(1);
    const [m] = await mailEventsOf("reassigned");
    expect(m.to[0].accountId).toBe("literature");
    expect(m.cc).toEqual([{ kind: "admins" }]);
    expect((await db.collection("auditLogs").where("action", "==", "claim.reassign").get()).size).toBe(1);
  });

  it("refuses non-admins and finance-stage claims", async () => {
    const id = await makeClaim("10.2");
    expect(await reason(reassign(as(u.evChair, { claimId: id, stage: "dept", round: 1, fromAccountId: "training-support", toAccountId: "literature", reason: "재지정합니다" })))).toBe("wrong_account_type");
    await approve(as(u.training, { claimId: id, stage: "dept", round: 1 }));
    await approve(as(u.evChair, { claimId: id, stage: "chair", round: 1 }));
    expect(await reason(reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "training-support", toAccountId: "facility-chair", reason: "재지정합니다" })))).toBe(
      "not_reassignable",
    );
  });
});

describe("admin queue (Q25)", () => {
  it("chair approving the dept stage sends the chair stage to the admin queue; reassigned to another chair", async () => {
    // 15 비전청년위원회 has one department with an unregistered leader → admin reassigns dept stage to its chair.
    const id = await makeClaim("15.1");
    const q0 = await listQueue(asAdmin(u.admin, { claimId: id }));
    expect(q0.item!.targets.map((t) => t.accountId)).toEqual(["vision-chair"]);
    await reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "youth", toAccountId: "vision-chair", reason: "부장 없는 위원회" }));
    expect(await openOf("youth")).toBe(0);
    expect(await openOf("vision-chair")).toBe(1);

    await approve(as(u.visionChair, { claimId: id, stage: "dept", round: 1 }));
    let c = await getClaim(id);
    expect(c.status).toBe("chair_review");
    expect(c.assignee).toMatchObject({ stage: "chair", accountId: null, role: "admin_queue" });
    expect(c.currentAssigneeIds).toEqual([]);
    expect(await openOf("vision-chair")).toBe(0);
    expect((await mailEventsOf("admin_queue_entered")).length).toBe(1);
    // Nobody can approve while queued.
    expect(await reason(approve(as(u.visionChair, { claimId: id, stage: "chair", round: 1 })))).toBe("admin_queue");

    const q = await listQueue(asAdmin(u.admin, {}));
    const item = q.queue!.find((i) => i.claimId === id)!;
    expect(item.canReject).toBe(false);
    // Other committees' chairs only; never the chair that approved the dept stage.
    expect(item.targets.map((t) => t.accountId).sort()).toEqual(["evangelism-chair", "facility-chair"]);
    expect(await reason(reassign(asAdmin(u.admin, { claimId: id, stage: "chair", round: 1, fromAccountId: null, toAccountId: "vision-chair", reason: "다른 위원장에게" })))).toBe(
      "target_out_of_scope",
    );
    expect(await reason(rejectQueued(asAdmin(u.admin, { claimId: id, stage: "chair", round: 1, reason: "처리자 없음" })))).toBe("queue_too_recent");

    await reassign(asAdmin(u.admin, { claimId: id, stage: "chair", round: 1, fromAccountId: null, toAccountId: "facility-chair", reason: "다른 위원장에게" }));
    c = await getClaim(id);
    expect(c.assignee).toMatchObject({ stage: "chair", accountId: "facility-chair", role: null, via: "reassign" });
    expect(await openOf("facility-chair")).toBe(1);
    await approve(as(u.facChair, { claimId: id, stage: "chair", round: 1 }));
    expect((await getClaim(id)).status).toBe("finance_review");
    expect(await openOf("facility-chair")).toBe(0);
  });

  it("admin rejects a queued claim after 7 days; counters unchanged; dept approver cc'd", async () => {
    const id = await makeClaim("15.1");
    await reassign(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1, fromAccountId: "youth", toAccountId: "vision-chair", reason: "부장 없는 위원회" }));
    await approve(as(u.visionChair, { claimId: id, stage: "dept", round: 1 }));
    await db.doc(`claims/${id}`).update({ "assignee.since": Timestamp.fromMillis(Date.now() - 8 * 86_400_000) });
    expect(await reason(rejectClaimDef.handler(asAdmin(u.admin, { claimId: id, stage: "chair", round: 1, reason: "처리자 없음 반려" })))).toBe("wrong_account_type");
    await rejectQueued(asAdmin(u.admin, { claimId: id, stage: "chair", round: 1, reason: "처리할 위원장 없음" }));
    const c = await getClaim(id);
    expect(c.status).toBe("rejected");
    expect(c.rejection).toMatchObject({ stage: "chair", accountId: "admin" });
    expect(await openOf("vision-chair")).toBe(0);
    const [m] = await mailEventsOf("claim_rejected");
    expect(m.cc.map((r: any) => r.accountId)).toEqual(["vision-chair"]);
    expect((await db.collection("auditLogs").where("action", "==", "claim.admin_queue_reject").get()).size).toBe(1);
  });
});

describe("adminRestoreCancelledClaim (6.6, 6.7)", () => {
  async function cancelledClaim(daysAgo = 1) {
    const id = await makeClaim("10.2");
    await rejectClaimDef.handler(as(u.training, { claimId: id, stage: "dept", round: 1, reason: "영수증이 흐립니다" }));
    await db.doc(`claims/${id}`).update({
      status: "cancelled",
      cancelled: { by: "claimant", reason: "", at: Timestamp.fromMillis(Date.now() - daysAgo * 86_400_000) },
      closedAt: Timestamp.fromMillis(Date.now() - daysAgo * 86_400_000),
    });
    await db.doc(`claims/${id}/files/f1`).set({ fileId: "f1", originalSha256: "abc", path: "claims/x/f1" });
    return id;
  }

  it("restores to rejected with new deadline, restoreNo and linkVersion; re-registers reservations", async () => {
    const id = await cancelledClaim();
    const before = await getClaim(id);
    await restore(asAdmin(u.admin, { claimId: id, reason: "실수로 취소함" }));
    const c = await getClaim(id);
    expect(c.status).toBe("rejected");
    expect(c.restoreNo).toBe(1);
    expect(c.linkVersion).toBe(before.linkVersion + 1);
    expect(c.cancelled).toBeNull();
    // The cancel-time closedAt must not survive (deposit link 180-day rule would treat the live claim as ended).
    expect(c.closedAt).toBeNull();
    expect(c.rejection.at.toMillis()).toBe(before.rejection.at.toMillis());
    expect(c.restoreInfo.restoredAt.toMillis()).toBeGreaterThan(before.rejection.at.toMillis());
    expect(c.rejection.reason).toBe("영수증이 흐립니다");
    const call = vi.mocked(prepareReservations).mock.calls[0][1];
    expect(call.mode).toBe("restore");
    expect(call.receipts[0].files).toEqual([{ fileId: "f1", originalSha256: "abc" }]);
    const [m] = await mailEventsOf("claim_restored");
    expect(m.cc).toEqual([{ kind: "admins" }]);
    expect((await eventsOf(id)).some((e) => e.type === "restored")).toBe(true);
    // Only once.
    await db.doc(`claims/${id}`).update({ status: "cancelled", cancelled: { by: "claimant", reason: "", at: Timestamp.now() } });
    expect(await reason(restore(asAdmin(u.admin, { claimId: id, reason: "다시 복구 요청" })))).toBe("already_restored");
  });

  it("refuses after 30 days, closed departments and reservation conflicts", async () => {
    const old = await cancelledClaim(31);
    expect(await reason(restore(asAdmin(u.admin, { claimId: old, reason: "실수로 취소함" })))).toBe("restore_expired");

    const closed = await cancelledClaim();
    await db.doc("departments/10.2").update({ status: "closing" });
    expect(await reason(restore(asAdmin(u.admin, { claimId: closed, reason: "실수로 취소함" })))).toBe("department_closed");
    await db.doc("departments/10.2").update({ status: "active", claimable: false });
    expect(await reason(restore(asAdmin(u.admin, { claimId: closed, reason: "실수로 취소함" })))).toBe("department_closed");
    await db.doc("departments/10.2").update({ claimable: true });
    // The committee document is read too (6.7 serialization with closing).
    await db.doc("committees/10").update({ status: "closing" });
    expect(await reason(restore(asAdmin(u.admin, { claimId: closed, reason: "실수로 취소함" })))).toBe("department_closed");
    await db.doc("committees/10").update({ status: "active", active: false });
    expect(await reason(restore(asAdmin(u.admin, { claimId: closed, reason: "실수로 취소함" })))).toBe("department_closed");
    await db.doc("committees/10").update({ active: true });

    vi.mocked(prepareReservations).mockResolvedValueOnce({
      ok: false,
      conflicts: [{ receiptId: "r1", kind: "same_file" }],
      warnings: [],
      commit: vi.fn(),
    });
    expect(await reason(restore(asAdmin(u.admin, { claimId: closed, reason: "실수로 취소함" })))).toBe("restore_conflict");
    expect((await getClaim(closed)).status).toBe("cancelled");
  });
});

describe("adminRotateClaimLinks (10.3 유출 의심 시 관리자 요청)", () => {
  const rotate = adminRotateClaimLinksDef.handler;

  it("bumps linkVersion, audits, records an event and mails fresh links", async () => {
    const id = await makeClaim("10.2");
    const res = await rotate(asAdmin(u.admin, { claimId: id, reason: "링크가 전달된 것 같음" }));
    expect(res).toEqual({ linkVersion: 2, mailed: true });
    expect((await getClaim(id)).linkVersion).toBe(2);
    const audit = await db.collection("auditLogs").where("action", "==", "claim.rotate_links").get();
    expect(audit.size).toBe(1);
    expect(audit.docs[0].get("reason")).toBe("링크가 전달된 것 같음");
    const [m] = await mailEventsOf("deposit_links_resend");
    expect(m.to).toEqual([{ kind: "claimant", email: "hong@example.com" }]);
    expect(m.data.items).toEqual([{ claimId: id, claimNo: expect.any(String), purposes: ["view", "edit", "cancel"] }]);
    const ev = (await eventsOf(id)).find((e) => e.type === "note");
    expect(ev.details).toMatchObject({ kind: "links_rotated", fromLinkVersion: 1, toLinkVersion: 2 });

    // Without mail: version still moves.
    const r2 = await rotate(asAdmin(u.admin, { claimId: id, reason: "다시 한 번 교체", sendLinks: false }));
    expect(r2).toEqual({ linkVersion: 3, mailed: false });
    expect(await mailEventsOf("deposit_links_resend")).toHaveLength(1);
  });

  it("rejected claims get edit/cancel links too; admin only; reason required", async () => {
    const id = await makeClaim("10.2");
    await rejectClaimDef.handler(as(u.training, { claimId: id, stage: "dept", round: 1, reason: "영수증이 흐립니다" }));
    await rotate(asAdmin(u.admin, { claimId: id, reason: "링크 유출 의심" }));
    const [m] = await mailEventsOf("deposit_links_resend");
    expect(m.data.items[0].purposes).toEqual(["view", "edit", "cancel"]);
    expect(await reason(rotate(as(u.finance, { claimId: id, reason: "링크 유출 의심" })))).toBe("wrong_account_type");
    expect(await reason(rotate(asAdmin(u.admin, { claimId: id, reason: "짧음" })))).toBe("reason_too_short");
    expect(await reason(rotate(asAdmin(u.admin, { claimId: "nope", reason: "링크 유출 의심" })))).toBe("claim_not_found");
  });
});
