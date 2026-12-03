// approveClaim / rejectClaim and the routing contract (design 6, 6.1, 6.3, 6.7, 7.1, 9.12).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { db, FieldValue } from "../../src/lib/firebase";
import { prepareDeptAssignment } from "../../src/claims/routing";
import { checkFinanceApprovable } from "../../src/duplicates/reserve";
import { approveClaimDef, rejectClaimDef } from "../../src/claims/approve";
import { resetEmulators } from "../helpers";
import { as, asAdmin, eventsOf, getClaim, mailEventsOf, makeClaim, openOf, openWork, reason, seedOrg } from "./fixtures";

const approve = approveClaimDef.handler;
const reject = rejectClaimDef.handler;

let u: Awaited<ReturnType<typeof seedOrg>>;

beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
  vi.mocked(checkFinanceApprovable).mockResolvedValue({ ok: true });
});

describe("routing contract (prepareDeptAssignment)", () => {
  it("assigns an active leader and requests approval", async () => {
    const id = await makeClaim("10.2");
    const c = await getClaim(id);
    expect(c.assignee).toMatchObject({ stage: "dept", accountId: "training-support", via: "normal", redirectedFrom: null });
    expect(c.currentAssigneeIds).toEqual(["training-support"]);
    expect(c.viewerIds.sort()).toEqual(["evangelism-chair", "training-support"]);
    expect(await openOf("training-support")).toBe(1);
    const mails = await mailEventsOf("approval_request");
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual([{ kind: "account", accountId: "training-support", holderRound: 1 }]);
  });

  it("waits on an unregistered leader and notifies the chair once per department and day", async () => {
    const a = await makeClaim("10.1");
    const b = await makeClaim("10.1");
    for (const id of [a, b]) {
      const c = await getClaim(id);
      expect(c.assignee.accountId).toBe("new-life-evangelism");
      expect(c.currentAssigneeIds).toEqual(["new-life-evangelism"]);
    }
    expect(await openOf("new-life-evangelism")).toBe(2);
    const notices = await mailEventsOf("unregistered_leader_pending");
    expect(notices).toHaveLength(1);
    expect(notices[0].to).toEqual([{ kind: "account", accountId: "evangelism-chair", holderRound: 1 }]);
    expect(notices[0].cc).toEqual([{ kind: "admins" }]);
    expect(await mailEventsOf("approval_request")).toHaveLength(0);
  });

  it("uses the redirect in effect for an unregistered leader", async () => {
    await db.doc("departments/10.1").update({
      redirectVersion: 3,
      redirect: { toDeptCode: "10.2", toId: "training-support", reason: "부장 미선출", setBy: { accountId: "x", authUid: "y" }, setAt: new Date() },
    });
    const id = await makeClaim("10.1");
    const c = await getClaim(id);
    expect(c.assignee).toMatchObject({
      accountId: "training-support",
      via: "redirect",
      redirectedFrom: { deptCode: "10.1", accountId: "new-life-evangelism", redirectVersion: 3 },
    });
    expect(c.viewerIds.sort()).toEqual(["evangelism-chair", "new-life-evangelism", "training-support"]);
    expect(await openOf("training-support")).toBe(1);
    expect(await openOf("new-life-evangelism")).toBe(0);
    const [m] = await mailEventsOf("approval_request");
    expect(m.data.redirectedFromDeptName).toBe("새생명전도부");
  });
});

describe("routing contract: organization usable (6.7)", () => {
  const ok = () =>
    db.runTransaction(async (tx) => (await prepareDeptAssignment(tx, { committeeCode: "10", departmentCode: "10.2" })).departmentOk);

  it("needs active && claimable && status active on both department and committee", async () => {
    expect(await ok()).toBe(true);
    const cases: [string, Record<string, unknown>][] = [
      ["departments/10.2", { status: "closing" }],
      ["departments/10.2", { status: "closed" }],
      ["departments/10.2", { claimable: false }],
      ["departments/10.2", { active: false }],
      ["committees/10", { status: "closing" }],
      ["committees/10", { claimable: false }],
      ["committees/10", { active: false }],
    ];
    for (const [path, patch] of cases) {
      const before = (await db.doc(path).get()).data()!;
      await db.doc(path).update(patch);
      expect(await ok(), `${path} ${JSON.stringify(patch)}`).toBe(false);
      await db.doc(path).set(before);
    }
    // Missing status counts as active.
    await db.doc("departments/10.2").update({ status: FieldValue.delete() });
    expect(await ok()).toBe(true);
    await db.doc("departments/10.2").update({ status: "active" });
    expect(await ok()).toBe(true);
  });
});

describe("approval chain", () => {
  it("dept → chair → finance → check_pending with exact counters, events and mail", async () => {
    const id = await makeClaim("10.2");
    await approve(as(u.training, { claimId: id, stage: "dept", round: 1 }));
    let c = await getClaim(id);
    expect(c.status).toBe("chair_review");
    expect(c.assignee).toMatchObject({ stage: "chair", accountId: "evangelism-chair" });
    expect(c.currentAssigneeIds).toEqual(["evangelism-chair"]);
    expect(c.approvals.dept).toMatchObject({ accountId: "training-support", authUid: u.training, holderName: "김훈련" });
    expect(await openOf("training-support")).toBe(0);
    expect(await openOf("evangelism-chair")).toBe(1);

    await approve(as(u.evChair, { claimId: id, stage: "chair", round: 1 }));
    c = await getClaim(id);
    expect(c.status).toBe("finance_review");
    expect(c.assignee).toMatchObject({ stage: "finance", accountId: null, role: "finance" });
    expect(c.currentAssigneeIds).toEqual([]);
    expect(await openOf("evangelism-chair")).toBe(0);
    expect(await openWork()).toBe(1);
    expect((await mailEventsOf("finance_review_request"))[0].to).toEqual([{ kind: "role", role: "finance" }]);

    await approve(as(u.finance, { claimId: id, stage: "finance", round: 1 }));
    c = await getClaim(id);
    expect(c.status).toBe("check_pending");
    expect(c.approvals.finance.accountId).toBe("finance");
    expect(await openWork()).toBe(1); // check_pending is still finance work

    const ev = await eventsOf(id);
    expect(ev.map((e) => e.toStatus).sort()).toEqual(["chair_review", "check_pending", "finance_review"]);
  });

  it("refuses non-assignees, admins, stale screens and finance approval without duplicate checks", async () => {
    const id = await makeClaim("10.2");
    expect(await reason(approve(as(u.literature, { claimId: id, stage: "dept", round: 1 })))).toBe("not_assignee");
    expect(await reason(approve(as(u.evChair, { claimId: id, stage: "dept", round: 1 })))).toBe("not_assignee");
    expect(await reason(approve(asAdmin(u.admin, { claimId: id, stage: "dept", round: 1 })))).toBe("wrong_account_type");
    expect(await reason(approve(as(u.training, { claimId: id, stage: "chair", round: 1 })))).toBe("claim_changed");
    expect(await reason(approve(as(u.training, { claimId: id, stage: "dept" })))).toBe("invalid_input");
    expect(await reason(approve(as(u.training, { claimId: id, stage: "dept", round: 2 })))).toBe("claim_changed");
    await approve(as(u.training, { claimId: id, stage: "dept", round: 1 }));
    await approve(as(u.evChair, { claimId: id, stage: "chair", round: 1 }));
    vi.mocked(checkFinanceApprovable).mockResolvedValueOnce({ ok: false, reason: "duplicate_unconfirmed" });
    expect(await reason(approve(as(u.finance, { claimId: id, stage: "finance", round: 1 })))).toBe("duplicate_unconfirmed");
    expect((await getClaim(id)).status).toBe("finance_review");
  });

  it("processes simultaneous approvals only once", async () => {
    const id = await makeClaim("10.2");
    const results = await Promise.allSettled([
      approve(as(u.training, { claimId: id, stage: "dept", round: 1 })),
      approve(as(u.training, { claimId: id, stage: "dept", round: 1 })),
      approve(as(u.training, { claimId: id, stage: "dept", round: 1 })),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await openOf("training-support")).toBe(0);
    expect(await openOf("evangelism-chair")).toBe(1);
    expect((await eventsOf(id)).filter((e) => e.type === "approved")).toHaveLength(1);
  });

  it("re-checks the login link inside the transaction (9.12)", async () => {
    const id = await makeClaim("10.2");
    await db.doc(`authAccounts/${u.training}`).update({ status: "retired" });
    expect(await reason(approve(as(u.training, { claimId: id, stage: "dept", round: 1 })))).toBe("login_not_active");
    await db.doc(`authAccounts/${u.training}`).update({ status: "active" });
    await db.doc("users/training-support").update({ authUid: "someone-else" });
    expect(await reason(approve(as(u.training, { claimId: id, stage: "dept", round: 1 })))).toBe("login_not_active");
    expect((await getClaim(id)).status).toBe("dept_review");
  });

  it("notifies admins when the chair account is not active", async () => {
    await db.doc("users/evangelism-chair").update({ status: "unregistered", authUid: null });
    const id = await makeClaim("10.2");
    await approve(as(u.training, { claimId: id, stage: "dept", round: 1 }));
    expect((await getClaim(id)).assignee.accountId).toBe("evangelism-chair");
    expect(await openOf("evangelism-chair")).toBe(1);
    const [m] = await mailEventsOf("chair_unavailable");
    expect(m.to).toEqual([{ kind: "admins" }, { kind: "ops" }]);
  });
});

describe("rejection", () => {
  it("requires a reason of 5+ characters", async () => {
    const id = await makeClaim("10.2");
    expect(await reason(reject(as(u.training, { claimId: id, stage: "dept", round: 1, reason: "  짧음  " })))).toBe("reason_too_short");
  });

  it("dept rejection: assignee cleared, counter −1, claimant mailed without cc", async () => {
    const id = await makeClaim("10.2");
    await reject(as(u.training, { claimId: id, stage: "dept", round: 1, reason: "영수증이 흐립니다" }));
    const c = await getClaim(id);
    expect(c.status).toBe("rejected");
    expect(c.assignee).toBeNull();
    expect(c.currentAssigneeIds).toEqual([]);
    expect(c.rejection).toMatchObject({ stage: "dept", accountId: "training-support", reason: "영수증이 흐립니다" });
    expect(await openOf("training-support")).toBe(0);
    const [m] = await mailEventsOf("claim_rejected");
    expect(m.to).toEqual([{ kind: "claimant", email: "hong@example.com" }]);
    expect(m.cc).toEqual([]);
  });

  it("chair rejection cc's the dept approver's current holder", async () => {
    const id = await makeClaim("10.2");
    await approve(as(u.training, { claimId: id, stage: "dept", round: 1 }));
    await db.doc("users/training-support").update({ holderRound: 2 }); // handed over in between (Q21)
    await reject(as(u.evChair, { claimId: id, stage: "chair", round: 1, reason: "예산 초과입니다" }));
    expect(await openOf("evangelism-chair")).toBe(0);
    const [m] = await mailEventsOf("claim_rejected");
    expect(m.cc).toEqual([{ kind: "account", accountId: "training-support", holderRound: 2 }]);
  });

  it("finance rejection: openWork −1, cc dept and chair, duplicate review discarded for the round", async () => {
    const id = await makeClaim("10.2");
    await approve(as(u.training, { claimId: id, stage: "dept", round: 1 }));
    await approve(as(u.evChair, { claimId: id, stage: "chair", round: 1 }));
    await db.doc(`claims/${id}/finance/duplicateReview`).set({ confirmations: [{ round: 1, receiptId: "r1" }] });
    expect(await openWork()).toBe(1);
    await reject(as(u.finance, { claimId: id, stage: "finance", round: 1, reason: "중복 영수증입니다" }));
    expect(await openWork()).toBe(0);
    const [m] = await mailEventsOf("claim_rejected");
    expect(m.cc.map((r: any) => r.accountId).sort()).toEqual(["evangelism-chair", "training-support"]);
    const review = (await db.doc(`claims/${id}/finance/duplicateReview`).get()).data()!;
    expect(review.discardedRounds).toEqual([1]);
    // Cannot act on a rejected claim.
    expect(await reason(approve(as(u.finance, { claimId: id, stage: "finance", round: 1 })))).toBe("not_pending");
  });
});
