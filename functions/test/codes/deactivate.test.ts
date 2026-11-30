import { beforeEach, describe, expect, it } from "vitest";
import { auth, db } from "../../src/lib/firebase";
import { adminDeactivateDef } from "../../src/codes/deactivate";
import { requireStaff } from "../../src/lib/session";
import { resetEmulators, fakeRequest, seedActiveAccount, staffToken } from "../helpers";
import { adminReq, reason, seedClaim, seedCommittee, seedDepartment } from "./fixtures";

const deact = adminDeactivateDef.handler;

describe("adminDeactivate (design 6.7, 9.9, 9.12)", () => {
  let leaderUid: string;
  beforeEach(async () => {
    await resetEmulators();
    await seedCommittee("10", "evangelism");
    await seedDepartment("10.1", "new-life-evangelism");
    await seedDepartment("10.2", "training-support");
    leaderUid = await seedActiveAccount("new-life-evangelism", "dept", "10.1");
    await seedActiveAccount("evangelism-chair", "chair", "10");
  });

  it("stays closing while an unfinished claim (rejected included) remains, then closes the account", async () => {
    await seedClaim("c1", "10", "10.1", "rejected");
    await seedClaim("c2", "10", "10.1", "deposited");
    await seedClaim("c3", "10", "10.2", "dept_review"); // other department, does not block
    const r1 = await deact(await adminReq({ kind: "department", code: "10.1", reason: "부서 통합" }));
    expect(r1).toMatchObject({ status: "closing", blockers: { unfinishedClaims: 1 }, accountId: "new-life-evangelism" });
    expect((await db.doc("departments/10.1").get()).data()).toMatchObject({ active: false, status: "closing", deactivateReason: "부서 통합" });
    expect((await db.doc("users/new-life-evangelism").get()).data()!.status).toBe("active");

    await db.doc("claims/c1").update({ status: "cancelled" });
    const r2 = await deact(await adminReq({ kind: "department", code: "10.1" }));
    expect(r2).toMatchObject({ status: "closed", blockers: { unfinishedClaims: 0 } });
    expect((await db.doc("departments/10.1").get()).data()!.status).toBe("closed");
    const u = (await db.doc("users/new-life-evangelism").get()).data()!;
    expect(u).toMatchObject({ status: "closed", authUid: null, credentialControl: { epoch: 1, opId: null } });
    expect((await db.doc(`authAccounts/${leaderUid}`).get()).data()!.status).toBe("retired");
    // The leader's session is now refused everywhere (9.12).
    await expect(requireStaff(fakeRequest({}, staffToken(leaderUid)))).rejects.toThrow(/login_not_active/);
    const actions = (await db.collection("auditLogs").get()).docs.map((d) => d.data().action).sort();
    expect(actions).toEqual(["account.close", "code.department.close", "code.department.deactivate"]);

    // Idempotent once closed.
    expect(await deact(await adminReq({ kind: "department", code: "10.1" }))).toMatchObject({ status: "closed" });
  });

  it("closes through the accounts revoke helper and disables the retired Auth user after commit", async () => {
    const uid = await seedActiveAccount("training-support", "dept", "10.2", { createAuthUser: true, uid: "uid-ts-auth" });
    const r = await deact(await adminReq({ kind: "department", code: "10.2", reason: "통합" }));
    expect(r).toMatchObject({ status: "closed", accountId: "training-support" });
    expect((await db.doc("users/training-support").get()).data()).toMatchObject({ status: "closed", authUid: null });
    expect((await db.doc(`authAccounts/${uid}`).get()).data()).toMatchObject({ status: "retired", needsAuthDisable: false });
    expect((await auth.getUser(uid)).disabled).toBe(true);
    const audit = (await db.collection("auditLogs").where("action", "==", "account.close").get()).docs.map((d) => d.data());
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ target: "users/training-support", reason: "department_closed:10.2" });
  });

  it("refuses to close an org whose linked account is not a chair/dept account", async () => {
    await seedDepartment("10.3", "finance-like", { leaderId: "finance" });
    await seedActiveAccount("finance", "finance", null);
    expect(await reason(deact(await adminReq({ kind: "department", code: "10.3" })))).toBe("wrong_account_type");
    expect((await db.doc("users/finance").get()).data()!.status).toBe("active");
    expect((await db.doc("departments/10.3").get()).data()!.status).toBe("closing");
  });

  it("does not close while the account holds assignments or another department redirects to it", async () => {
    await db.doc("users/new-life-evangelism").update({ openAssignments: 1 });
    await db.doc("departments/10.2").update({ redirect: { toDeptCode: "10.1", toId: "new-life-evangelism", reason: "x" } });
    const r = await deact(await adminReq({ kind: "department", code: "10.1" }));
    expect(r).toMatchObject({ status: "closing", blockers: { openAssignments: 1, redirectsFrom: ["10.2"] } });
  });

  it("closes a committee only when no claim of any of its departments is unfinished", async () => {
    await seedClaim("c1", "10", "10.2", "check_sent");
    expect(await deact(await adminReq({ kind: "committee", code: "10" }))).toMatchObject({ status: "closing", blockers: { unfinishedClaims: 1 } });
    await db.doc("claims/c1").update({ status: "deposited" });
    expect(await deact(await adminReq({ kind: "committee", code: "10" }))).toMatchObject({ status: "closed", accountId: "evangelism-chair" });
    expect((await db.doc("users/evangelism-chair").get()).data()!.status).toBe("closed");
    expect(await reason(deact(await adminReq({ kind: "committee", code: "99" })))).toBe("committee_not_found");
  });

  it("serializes with a concurrent cancelled-claim restore through the department doc", async () => {
    // Stand-in for adminRestoreCancelledClaim: reads the department doc, refuses unless active, makes the claim rejected.
    const restore = () =>
      db.runTransaction(async (tx) => {
        const [d, c] = await Promise.all([tx.get(db.doc("departments/10.1")), tx.get(db.doc("claims/c9"))]);
        if (!d.data()!.active) throw new Error("department_closed");
        if (c.data()!.status !== "cancelled") throw new Error("not_cancelled");
        tx.update(c.ref, { status: "rejected" });
      }).then(() => "restored", () => "refused");
    for (let n = 0; n < 4; n++) {
      await seedDepartment("10.1", "new-life-evangelism");
      await db.doc("users/new-life-evangelism").update({ status: "active", authUid: leaderUid });
      await seedClaim("c9", "10", "10.1", "cancelled");
      const [rs, dr] = await Promise.all([restore(), deact(await adminReq({ kind: "department", code: "10.1" }))]);
      const claim = (await db.doc("claims/c9").get()).data()!;
      // Never: the claim came back to life AND the department (and its account) got closed.
      if (rs === "restored") {
        expect(claim.status).toBe("rejected");
        expect(dr.status).toBe("closing");
      } else {
        expect(dr.status).toBe("closed");
      }
    }
  });

  it("is admin only", async () => {
    const chairUid = (await db.doc("users/evangelism-chair").get()).data()!.authUid;
    expect(await reason(deact(fakeRequest({ kind: "department", code: "10.1" }, staffToken(chairUid))))).toBe("wrong_account_type");
    const adminUid = (await db.doc("users/admin").get()).data()?.authUid ?? (await seedActiveAccount("admin", "admin", null));
    expect(await reason(deact(fakeRequest({ kind: "department", code: "10.1" }, staffToken(adminUid))))).toBe("totp_required");
    expect((await db.doc("departments/10.1").get()).data()!.active).toBe(true);
  });
});
