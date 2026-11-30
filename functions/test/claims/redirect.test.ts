// setLeaderRedirect / getCommitteeDepartments / moveRedirectedClaims worker (design 6.3, 6.7 리다이렉트 이동).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/duplicates/reserve", () => ({
  checkFinanceApprovable: vi.fn(async () => ({ ok: true })),
  prepareReservations: vi.fn(),
  prepareRelease: vi.fn(),
  enqueueDuplicateScan: vi.fn(),
}));

import { db } from "../../src/lib/firebase";
import { getCommitteeDepartmentsDef, processRedirectMove, setLeaderRedirectDef } from "../../src/claims/redirect";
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

  it("rejects active leaders, self, other committees, chains and short reasons", async () => {
    const r = (deptCode: string, toDeptCode: string, why = "부장 미선출입니다") =>
      reason(setRedirect(as(u.evChair, { deptCode, toDeptCode, reason: why })));
    expect(await r("10.2", "10.3")).toBe("leader_active");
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
    await approveClaimDef.handler(as(u.training, { claimId: waiting[0] }));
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
