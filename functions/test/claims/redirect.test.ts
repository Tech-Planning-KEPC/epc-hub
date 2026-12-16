// setLeaderRedirect / getCommitteeDepartments / moveRedirectedClaims worker (design 6.3, 6.7 리다이렉트 이동).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { db, Timestamp } from "../../src/lib/firebase";
import {
  closeRedirectHistory,
  getCommitteeDepartmentsDef,
  listRedirectHistoryDef,
  processRedirectMove,
  resumeStalledRedirectMoves,
  setLeaderRedirectDef,
  STALLED_MOVE_MS,
} from "../../src/claims/redirect";
import { approveClaimDef } from "../../src/claims/approve";
import { resetEmulators } from "../helpers";
import { as, asAdmin, eventsOf, getClaim, mailEventsOf, makeClaim, openOf, reason, seedOrg } from "./fixtures";

const setRedirect = setLeaderRedirectDef.handler;
const getDepts = getCommitteeDepartmentsDef.handler;

let u: Awaited<ReturnType<typeof seedOrg>>;
beforeEach(async () => {
  await resetEmulators();
  u = await seedOrg();
});

const dept = async (code: string) => (await db.doc(`departments/${code}`).get()).data() as any;

describe("setLeaderRedirect checks (one transaction)", () => {
  it("only the committee's chair or an admin may set it", async () => {
    expect(await reason(setRedirect(as(u.facChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" })))).toBe("not_committee_chair");
    expect(await reason(setRedirect(as(u.training, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" })))).toBe("wrong_account_type");
    expect(await reason(setRedirect(asAdmin(u.admin, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" })))).toBe("ok");
  });

  it("rejects self, other committees, chains and short reasons", async () => {
    const r = (deptCode: string, toDeptCode: string, why = "부장 미선출입니다") =>
      reason(setRedirect(as(u.evChair, { deptCode, toDeptCode, reason: why })));
    // 9.14.1: an active leader's department can be redirected too (delegation); release it again.
    expect(await r("10.2", "10.3")).toBe("ok");
    expect((await dept("10.2")).redirect.kind).toBe("delegation");
    await setRedirect(as(u.evChair, { deptCode: "10.2", toDeptCode: null, reason: "" }));
    expect(await r("10.1", "10.1")).toBe("redirect_self");
    expect(await r("10.1", "20.1")).toBe("redirect_other_committee");
    expect(await r("10.1", "10.2", "짧음")).toBe("reason_too_short");
    // target not active
    await db.doc("users/literature").update({ status: "resetting" });
    expect(await r("10.1", "10.3")).toBe("target_not_active");
    await db.doc("users/literature").update({ status: "active" });
    // A→B then B→C is a chain: B is not active leader-less here, so simulate: make 10.3's leader inactive and
    // redirect 10.3 → 10.2; then 10.1 → 10.3 must fail (target redirected).
    await db.doc("users/literature").update({ status: "unregistered" });
    expect(await r("10.3", "10.2")).toBe("ok");
    expect(await r("10.1", "10.3")).toBe("target_not_active");
    await db.doc("users/literature").update({ status: "active" }); // pretend 10.3's leader got active again
    expect(await r("10.1", "10.3")).toBe("target_redirected");
  });

  it("rejects when the original leader is itself a redirect target", async () => {
    // 10.3 → new-life-evangelism (simulated directly), then 10.1 cannot redirect anywhere.
    await db.doc("departments/10.3").update({
      redirect: { toDeptCode: "10.1", toId: "new-life-evangelism", reason: "x", setBy: { accountId: "a", authUid: "b" }, setAt: new Date() },
    });
    expect(await reason(setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" })))).toBe(
      "leader_is_redirect_target",
    );
  });
});

describe("redirect set, move worker, clear", () => {
  it("bumps redirectVersion, audits, mails and moves waiting claims", async () => {
    const waiting = [await makeClaim("10.1"), await makeClaim("10.1")];
    expect(await openOf("new-life-evangelism")).toBe(2);
    const res = await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "2027년 부장 미선출" }));
    expect(res.redirectVersion).toBe(1);
    expect((await dept("10.1")).redirect).toMatchObject({ toDeptCode: "10.2", toId: "training-support" });
    const audit = await db.collection("auditLogs").where("action", "==", "redirect.set").get();
    expect(audit.size).toBe(1);
    const [m] = await mailEventsOf("redirect_changed");
    expect(m.to[0].accountId).toBe("training-support");
    expect(m.cc[0].accountId).toBe("evangelism-chair");

    const r = await processRedirectMove(res.moveId!);
    expect(r).toEqual({ moved: 2, status: "done" });
    for (const id of waiting) {
      const c = await getClaim(id);
      expect(c.assignee).toMatchObject({
        accountId: "training-support",
        via: "redirect",
        redirectedFrom: { deptCode: "10.1", accountId: "new-life-evangelism", redirectVersion: 1 },
      });
      expect(c.viewerIds).toContain("new-life-evangelism");
      expect(c.viewerIds).toContain("training-support");
      expect((await eventsOf(id)).some((e) => e.type === "redirected")).toBe(true);
    }
    expect(await openOf("new-life-evangelism")).toBe(0);
    expect(await openOf("training-support")).toBe(2);
    // Re-running is a no-op.
    expect((await processRedirectMove(res.moveId!)).moved).toBe(0);
    expect(await openOf("training-support")).toBe(2);

    // The redirected leader approves like their own claim.
    await approveClaimDef.handler(as(u.training, { claimId: waiting[0], stage: "dept", round: 1 }));
    expect((await getClaim(waiting[0])).status).toBe("chair_review");

    // New claims after the redirect go straight to the target.
    const fresh = await makeClaim("10.1");
    expect((await getClaim(fresh)).assignee.via).toBe("redirect");

    // Clear: new claims wait on the original account again; moved claims stay.
    const cleared = await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: null, reason: "" }));
    expect(cleared.redirectVersion).toBe(2);
    expect((await dept("10.1")).redirect).toBeNull();
    const later = await makeClaim("10.1");
    expect((await getClaim(later)).assignee.accountId).toBe("new-life-evangelism");
    expect((await getClaim(waiting[1])).assignee.accountId).toBe("training-support");
  });

  it("stops moving when the redirect version changed", async () => {
    await makeClaim("10.1");
    const res = await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" }));
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: null, reason: "" }));
    const r = await processRedirectMove(res.moveId!);
    expect(r.status).toBe("superseded");
    expect(await openOf("new-life-evangelism")).toBe(1);
    expect(await openOf("training-support")).toBe(0);
  });
});

describe("getCommitteeDepartments", () => {
  it("shows leader status and redirects for the chair's committee only", async () => {
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" }));
    const r = await getDepts(as(u.evChair, {}));
    expect(r.committee?.code).toBe("10");
    const byCode = Object.fromEntries(r.departments.map((d) => [d.code, d]));
    expect(byCode["10.1"].leader?.status).toBe("unregistered");
    expect(byCode["10.1"].redirect?.toDeptName).toBe("훈련지원부");
    expect(byCode["10.2"].receivesFrom).toEqual([{ code: "10.1", name: "새생명전도부" }]);
    expect(await reason(getDepts(as(u.evChair, { committeeCode: "20" })))).toBe("not_committee_chair");
    const adm = await getDepts(asAdmin(u.admin, { committeeCode: "20" }));
    expect(adm.departments.map((d) => d.code)).toEqual(["20.1"]);
    expect(adm.committees.length).toBe(3);
  });
});

describe("getCommitteeDepartments: the leader's linked login uid (9.10.2 D6 expectAuthUid)", () => {
  it("chair: only for dept accounts of its own committee; admin: any; unlinked leaders null", async () => {
    // 10.3's leader points at an account outside committee 10 (a dept account of 20.1): not in the chair's scope.
    await db.doc("departments/10.3").update({ leaderId: "facility" });
    const r = await getDepts(as(u.evChair, {}));
    const leaderOf = (code: string, v = r) => v.departments.find((d) => d.code === code)?.leader;
    expect(leaderOf("10.2")?.authUid).toBe(u.training);
    expect(leaderOf("10.1")?.authUid).toBeNull(); // unregistered: no login
    expect(leaderOf("10.3")?.accountId).toBe("facility");
    expect(leaderOf("10.3")?.authUid).toBeNull();
    // Admin: every leader's uid, any committee.
    const adm = await getDepts(asAdmin(u.admin, { committeeCode: "10" }));
    expect(leaderOf("10.2", adm)?.authUid).toBe(u.training);
    expect(leaderOf("10.3", adm)?.authUid).toBe(u.facility);
    expect(leaderOf("20.1", await getDepts(asAdmin(u.admin, { committeeCode: "20" })))?.authUid).toBe(u.facility);
    // A chair account set as a leader of its own committee is not a dept account: no uid for the chair.
    await db.doc("departments/10.2").update({ leaderId: "evangelism-chair" });
    expect(leaderOf("10.2", await getDepts(as(u.evChair, {})))?.authUid).toBeNull();
  });
});

describe("redirect move resume (worker crash safety net)", () => {
  it("a move left pending/running is resumed by the sweep once stalled; fresh moves are left to the trigger", async () => {
    const waiting = [await makeClaim("10.1"), await makeClaim("10.1")];
    const res = await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" }));
    // Simulate a worker that died after marking the move running.
    await db.doc(`redirectMoves/${res.moveId}`).update({ status: "running" });
    expect((await resumeStalledRedirectMoves()).resumed).toEqual([]); // too recent: the trigger may still run
    expect((await getClaim(waiting[0])).assignee.accountId).toBe("new-life-evangelism");

    const r = await resumeStalledRedirectMoves(Date.now() + STALLED_MOVE_MS + 1000);
    expect(r.resumed).toEqual([res.moveId]);
    for (const id of waiting) expect((await getClaim(id)).assignee.accountId).toBe("training-support");
    const move = (await db.doc(`redirectMoves/${res.moveId}`).get()).data() as any;
    expect(move.status).toBe("done");
    expect(move.moved).toBe(2);
    // Done moves are not picked up again.
    expect((await resumeStalledRedirectMoves(Date.now() + STALLED_MOVE_MS + 1000)).resumed).toEqual([]);
  });
});

describe("redirect history (6.3 이력: 기간·건수·설정 위원장)", () => {
  const list = listRedirectHistoryDef.handler;

  it("records set/change/clear periods with moved and routed counts", async () => {
    await makeClaim("10.1");
    const first = await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "2027년 부장 미선출" }));
    await processRedirectMove(first.moveId!);
    await makeClaim("10.1"); // routed through the redirect at submit time
    await makeClaim("10.1");
    // Change the target: closes period 1, opens period 2.
    await setRedirect(asAdmin(u.admin, { deptCode: "10.1", toDeptCode: "10.3", reason: "훈련지원부 부담 분산" }));
    await makeClaim("10.1");
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: null, reason: "" }));

    const r = await list(asAdmin(u.admin, {}));
    expect(r.items.length).toBe(2);
    const p1 = r.items.find((i) => i.toDeptCode === "10.2")!;
    const p2 = r.items.find((i) => i.toDeptCode === "10.3")!;
    expect(p1).toMatchObject({
      deptCode: "10.1",
      departmentName: "새생명전도부",
      toDeptName: "훈련지원부",
      movedCount: 1,
      routedCount: 2,
      endKind: "changed",
      current: false,
      setBy: { accountId: "evangelism-chair", holderName: "최위원장" },
      reason: "2027년 부장 미선출",
    });
    expect(p1.setAt).toBeTypeOf("number");
    expect(p1.endedAt).toBeTypeOf("number");
    expect(p2).toMatchObject({ movedCount: 0, routedCount: 1, endKind: "cleared", setBy: { accountId: "admin" } });
    expect(p2.endedBy).toMatchObject({ accountId: "evangelism-chair" });
  });

  it("chair sees own committee only; current flag; auto-clear helper closes the period", async () => {
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: "10.2", reason: "부장 미선출" }));
    const mine = await list(as(u.evChair, {}));
    expect(mine.committeeCode).toBe("10");
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0].current).toBe(true);
    expect(mine.items[0].endedAt).toBeNull();
    expect(await reason(list(as(u.facChair, { committeeCode: "10" })))).toBe("not_committee_chair");
    expect((await list(as(u.facChair, {}))).items).toEqual([]);
    expect(await reason(list(as(u.training, {})))).toBe("wrong_account_type");

    // The accounts module's auto-clear (leader registered) closes the period through closeRedirectHistory.
    await db.runTransaction(async (tx) => {
      const d = (await tx.get(db.doc("departments/10.1"))).data() as any;
      closeRedirectHistory(tx, d, { kind: "auto_cleared", by: "system" });
      tx.update(db.doc("departments/10.1"), { redirect: null, redirectVersion: d.redirectVersion + 1 });
    });
    const after = await list(asAdmin(u.admin, { committeeCode: "10" }));
    expect(after.items[0]).toMatchObject({ endKind: "auto_cleared", endedBy: "system", current: false });
  });

  it("a period that began before history existed is backfilled from the department when it ends", async () => {
    await db.doc("departments/10.1").update({
      redirect: {
        toDeptCode: "10.2",
        toId: "training-support",
        reason: "예전 설정",
        setBy: { accountId: "evangelism-chair", authUid: "uid-evangelism-chair" },
        setAt: Timestamp.fromMillis(Date.now() - 86_400_000),
      },
      redirectVersion: 4,
    });
    await makeClaim("10.1"); // routed: creates the record by merge
    await setRedirect(as(u.evChair, { deptCode: "10.1", toDeptCode: null, reason: "" }));
    const r = await list(asAdmin(u.admin, {}));
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ id: "10.1_4", routedCount: 1, endKind: "cleared", toDeptName: "훈련지원부", reason: "예전 설정" });
  });
});
