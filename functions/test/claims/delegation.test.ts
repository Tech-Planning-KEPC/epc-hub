// 9.14.1 temporary delegation (redirect on an active leader) and 9.14.10 F boundaries; 9.14.10 C "can process" rewiring.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { db, Timestamp } from "../../src/lib/firebase";
import {
  expireRedirects,
  getCommitteeDepartmentsDef,
  getMyRedirectStatusDef,
  listRedirectHistoryDef,
  prepareRedirectAutoReleaseTx,
  processRedirectMove,
  processRedirectReturn,
  releaseUnavailableRedirects,
  setLeaderRedirectDef,
} from "../../src/claims/redirect";
import { approveClaimDef, rejectClaimDef } from "../../src/claims/approve";
import { adminReassignDef, listAdminQueueDef } from "../../src/claims/admin";
import { addDays, pacificDate } from "../../src/shared/time";
import { resetEmulators } from "../helpers";
import { as, asAdmin, eventsOf, getClaim, mailEventsOf, makeClaim, openOf, reason, seedOrg } from "./fixtures";

const setRedirect = setLeaderRedirectDef.handler;
const today = () => pacificDate(new Date());
const dept = async (code: string) => (await db.doc(`departments/${code}`).get()).data() as any;
const mustChange = (uid: string) =>
  db.doc(`authAccounts/${uid}`).update({ mustChange: true, mustChangeUntil: Timestamp.fromMillis(Date.now() + 7 * 86_400_000) });

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
});

/** Delegate 10.2 (active 훈련지원부) → 10.3 (문서전도부). */
const delegate = (extra: Record<string, unknown> = {}) =>
  setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: "10.3", reason: "부장 출장 중", ...extra }));

describe("setting a delegation (9.14.1)", () => {
  it("is allowed on an active leader: kind, endsOn/endsAt, mails to both leaders, audit", async () => {
    const endsOn = addDays(today(), 10);
    const res = await delegate({ endsOn });
    expect(res.moveId).toBeTruthy();
    const r = (await dept("10.2")).redirect;
    expect(r).toMatchObject({ kind: "delegation", endsOn, toId: "literature", moveExisting: true });
    expect(r.endsAt.toMillis()).toBeGreaterThan(Date.now());
    const changed = await mailEventsOf("redirect_changed");
    expect(changed[0].to[0].accountId).toBe("literature");
    expect(changed[0].data).toMatchObject({ kind: "delegation", endsOn, action: "set" });
    const delegated = await mailEventsOf("redirect_delegated");
    expect(delegated).toHaveLength(1);
    expect(delegated[0].to[0].accountId).toBe("training-support");
    const audit = await db.collection("auditLogs").where("action", "==", "redirect.set").get();
    expect(audit.docs[0].get("details")).toMatchObject({ kind: "delegation", endsOn, moveExisting: true });
    // A vacancy redirect keeps kind "vacancy" and sends no delegation notice.
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.3", reason: "부장 미선출" }));
    // 10.3's leader is now a target; 10.1 → 10.3 is allowed (10.1's leader is not a target).
    expect((await dept("10.1")).redirect?.kind).toBe("vacancy");
    expect(await mailEventsOf("redirect_delegated")).toHaveLength(1);
  });

  it("validates endsOn (today .. +90 days) and the existing chain rules", async () => {
    expect(await reason(delegate({ endsOn: addDays(today(), -1) }))).toBe("invalid_ends_on");
    expect(await reason(delegate({ endsOn: addDays(today(), 91) }))).toBe("invalid_ends_on");
    expect(await reason(delegate({ endsOn: "2026-02-30" }))).toBe("invalid_ends_on");
    expect(await reason(delegate({ endsOn: addDays(today(), 90) }))).toBe("ok");
    // 10.3's leader is now a target: it cannot be redirected itself (chain), and nobody can redirect to 10.2.
    expect(await reason(setRedirect(as(u.evChair, { deptCode: "10.3", toDeptCode: "10.2", reason: "부장 출장 중" })))).toBe(
      "target_redirected",
    );
    expect(await reason(setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" })))).toBe(
      "target_redirected",
    );
  });

  it("refuses a target that cannot process (forced password change)", async () => {
    await mustChange(u.literature);
    expect(await reason(delegate())).toBe("target_not_active");
  });
});

describe("routing and the original holder (9.14.10 F)", () => {
  it("moves waiting claims and routes new ones; the original holder only views", async () => {
    const waiting = await makeClaim("10.2");
    expect((await getClaim(waiting)).assignee.accountId).toBe("training-support");
    const res = await delegate();
    await processRedirectMove(res.moveId!);
    expect((await getClaim(waiting)).assignee).toMatchObject({ accountId: "literature", via: "redirect" });
    const fresh = await makeClaim("10.2");
    expect((await getClaim(fresh)).assignee).toMatchObject({ accountId: "literature", via: "redirect" });
    expect((await getClaim(fresh)).viewerIds).toContain("training-support");
    const [mail] = (await mailEventsOf("approval_request")).filter((m) => m.claimId === fresh);
    expect(mail.data.redirectKind).toBe("delegation");
    expect(await reason(approveClaimDef.handler(as(u.training, { claimId: fresh, stage: "dept", round: 1 })))).toBe("not_assignee");
  });

  it("moveExisting off: claims stay on the original as 처리 대기 (위임 중), approve/reject refused at commit", async () => {
    const waiting = await makeClaim("10.2");
    const res = await delegate({ moveExisting: false });
    expect(res.moveId).toBeNull();
    expect((await getClaim(waiting)).assignee.accountId).toBe("training-support");
    expect(await reason(approveClaimDef.handler(as(u.training, { claimId: waiting, stage: "dept", round: 1 })))).toBe("delegated_away");
    expect(await reason(rejectClaimDef.handler(as(u.training, { claimId: waiting, stage: "dept", round: 1, reason: "영수증 불명확" })))).toBe("delegated_away");

    const view = await getCommitteeDepartmentsDef.handler(as(u.evChair, {}));
    const d102 = view.departments.find((d) => d.code === "10.2")!;
    expect(d102.redirect).toMatchObject({ kind: "delegation", moveExisting: false, pendingOnOriginal: 1, inEffect: true });
    expect(d102.leader?.processable).toBe(true);
    const mine = await getMyRedirectStatusDef.handler(as(u.training, {}));
    expect(mine.redirect).toMatchObject({ toDeptName: "문서전도부", kind: "delegation", pendingOnMe: 1 });

    // Release (return on: nothing moved, nothing to return) → the original can act again.
    await setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "" }));
    expect((await getMyRedirectStatusDef.handler(as(u.training, {}))).redirect).toBeNull();
    expect(await reason(approveClaimDef.handler(as(u.training, { claimId: waiting, stage: "dept", round: 1 })))).toBe("ok");
  });

  it("an admin reassignment lifts the block", async () => {
    const waiting = await makeClaim("10.2");
    await delegate({ moveExisting: false });
    await adminReassignDef.handler(asAdmin(u.admin, { claimId: waiting, stage: "dept", round: 1, fromAccountId: "training-support", toAccountId: "literature", reason: "위임 중 대신 처리" }));
    expect(await reason(approveClaimDef.handler(as(u.literature, { claimId: waiting, stage: "dept", round: 1 })))).toBe("ok");
  });

  it("an expired delegation is not used for new claims even before the daily job, and the original may act", async () => {
    await delegate({ moveExisting: false });
    await db.doc("departments/10.2").update({ "redirect.endsAt": Timestamp.fromMillis(Date.now() - 1000), "redirect.endsOn": addDays(today(), -1) });
    const fresh = await makeClaim("10.2");
    expect((await getClaim(fresh)).assignee).toMatchObject({ accountId: "training-support", via: "normal" });
    expect(await reason(approveClaimDef.handler(as(u.training, { claimId: fresh, stage: "dept", round: 1 })))).toBe("ok");
  });
});

describe("release and return (9.14.10 F)", () => {
  async function delegatedWithMoved(n = 2) {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await makeClaim("10.2"));
    const res = await delegate();
    await processRedirectMove(res.moveId!);
    return ids;
  }

  it("return on: claims moved through this redirect and still at dept_review go back; approved ones stay", async () => {
    const [a, b] = await delegatedWithMoved(2);
    const routed = await makeClaim("10.2");
    await approveClaimDef.handler(as(u.literature, { claimId: b, stage: "dept", round: 1 })); // approval first → not returned
    expect(await openOf("literature")).toBe(2);
    const rel = await setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "출장 끝남" }));
    expect(rel.returnId).toBe("10.2_2");
    const out = await processRedirectReturn(rel.returnId!);
    expect(out).toMatchObject({ returned: 2, status: "done" });
    for (const id of [a, routed]) {
      const c = await getClaim(id);
      expect(c.assignee).toMatchObject({ accountId: "training-support", via: "normal" });
      expect(c.viewerIds).toContain("literature"); // 6.1: the previous assignee keeps viewing this round
      expect((await eventsOf(id)).some((e) => e.type === "redirected" && e.details?.kind === "returned")).toBe(true);
    }
    expect((await getClaim(b)).status).toBe("chair_review");
    expect(await openOf("literature")).toBe(0);
    expect(await openOf("training-support")).toBe(2);
    // a: the submit-time mail + the return mail; routed: the return mail.
    expect((await mailEventsOf("approval_request")).filter((m) => m.to[0].accountId === "training-support" && [a, routed].includes(m.claimId))).toHaveLength(3);
    // Return first → the target's approval fails at commit.
    expect(await reason(approveClaimDef.handler(as(u.literature, { claimId: a, stage: "dept", round: 1 })))).toBe("not_assignee");
    // Idempotent.
    expect((await processRedirectReturn(rel.returnId!)).returned).toBe(0);
    const h = await listRedirectHistoryDef.handler(as(u.evChair, {}));
    expect(h.items[0]).toMatchObject({ kind: "delegation", endKind: "cleared", movedCount: 2, routedCount: 1, returnedCount: 2 });
    // Release mail goes to the target and the original holder.
    const rel2 = (await mailEventsOf("redirect_changed")).find((m) => m.data.action === "cleared")!;
    expect(rel2.to.map((t: any) => t.accountId).sort()).toEqual(["literature", "training-support"]);
  });

  it("return off: moved claims stay with the target", async () => {
    const [a] = await delegatedWithMoved(1);
    const rel = await setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "", returnMoved: false }));
    expect(rel.returnId).toBeNull();
    expect((await getClaim(a)).assignee.accountId).toBe("literature");
  });

  it("stops when a newer redirect was set; keeps claims when the original cannot process", async () => {
    const [a] = await delegatedWithMoved(1);
    const rel = await setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "" }));
    await delegate(); // newer redirect before the return ran
    expect((await processRedirectReturn(rel.returnId!)).status).toBe("superseded");
    expect((await getClaim(a)).assignee.accountId).toBe("literature");

    const b = await makeClaim("10.2"); // routed through the newer redirect
    const rel2 = await setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "" }));
    await mustChange(u.training);
    const out = await processRedirectReturn(rel2.returnId!);
    expect(out).toMatchObject({ returned: 0, kept: 1, status: "done" });
    expect((await getClaim(b)).assignee.accountId).toBe("literature");
    expect((await getClaim(a)).assignee.accountId).toBe("literature"); // moved by the older redirect: not this return
  });

  it("끝나는 날: the daily expiry releases with return", async () => {
    const [a] = await delegatedWithMoved(1);
    await db.doc("departments/10.2").update({ "redirect.endsAt": Timestamp.fromMillis(Date.now() - 1000) });
    const r = await expireRedirects();
    expect(r.expired).toEqual(["10.2"]);
    expect((await dept("10.2")).redirect).toBeNull();
    expect((await getClaim(a)).assignee.accountId).toBe("training-support");
    const m = (await mailEventsOf("redirect_changed")).find((x) => x.data.action === "expired")!;
    expect(m.to.map((t: any) => t.accountId).sort()).toEqual(["literature", "training-support"]);
    expect(m.cc[0].accountId).toBe("evangelism-chair");
    expect((await expireRedirects()).expired).toEqual([]);
  });

  it("target no longer processable: new claims skip it, the sweep releases with return", async () => {
    const [a] = await delegatedWithMoved(1);
    await mustChange(u.literature);
    const fresh = await makeClaim("10.2");
    expect((await getClaim(fresh)).assignee.accountId).toBe("training-support");
    const r = await releaseUnavailableRedirects();
    expect(r.released).toEqual(["10.2"]);
    expect((await getClaim(a)).assignee.accountId).toBe("training-support");
    expect(await mailEventsOf("redirect_target_unavailable")).toHaveLength(0); // original can process
  });

  it("vacancy whose target becomes unavailable notifies the chair (original cannot process either)", async () => {
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.3", reason: "부장 미선출" }));
    await db.doc("users/literature").update({ status: "quarantined" });
    expect((await releaseUnavailableRedirects()).released).toEqual(["10.1"]);
    const [m] = await mailEventsOf("redirect_target_unavailable");
    expect(m.to[0].accountId).toBe("evangelism-chair");
  });
});

describe("registration auto-release helper", () => {
  it("releases any redirect without return", async () => {
    await makeClaim("10.2");
    const res = await delegate();
    await processRedirectMove(res.moveId!);
    await db.runTransaction(async (tx) => {
      const p = await prepareRedirectAutoReleaseTx(tx, "training-support");
      expect(p.released).toBe(true);
      p.apply();
    });
    expect((await dept("10.2")).redirect).toBeNull();
    expect(await db.collection("redirectReturns").get().then((s) => s.size)).toBe(0);
    expect(await openOf("literature")).toBe(1);
    const h = await listRedirectHistoryDef.handler(as(u.evChair, {}));
    expect(h.items[0]).toMatchObject({ endKind: "auto_cleared", endedBy: "system" });
    // No redirect: nothing to do.
    await db.runTransaction(async (tx) => {
      const p = await prepareRedirectAutoReleaseTx(tx, "training-support");
      expect(p.released).toBe(false);
      p.apply();
    });
  });
});

describe("9.14.10 C: can-process criterion in the claims module", () => {
  it("reassign targets and checks exclude accounts with a forced password change", async () => {
    const c = await makeClaim("10.2");
    await mustChange(u.literature);
    const { item } = await listAdminQueueDef.handler(asAdmin(u.admin, { claimId: c }));
    expect(item!.targets.map((t) => t.accountId)).not.toContain("literature");
    expect(await reason(adminReassignDef.handler(asAdmin(u.admin, { claimId: c, stage: "dept", round: 1, fromAccountId: "training-support", toAccountId: "literature", reason: "처리 위임 요청" })))).toBe(
      "target_not_active",
    );
  });

  it("chair approval mail only to a processable chair; otherwise chair_unavailable", async () => {
    const c = await makeClaim("10.2");
    await mustChange(u.evChair);
    await approveClaimDef.handler(as(u.training, { claimId: c, stage: "dept", round: 1 }));
    expect((await mailEventsOf("approval_request")).filter((m) => m.data.stage === "chair")).toHaveLength(0);
    expect(await mailEventsOf("chair_unavailable")).toHaveLength(1);
  });
});
