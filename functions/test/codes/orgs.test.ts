import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/accounts/contract", async () => {
  const f = await import("./fixtures");
  return { prepareEnsurePositionAccount: vi.fn(f.fakeEnsure) };
});

import { db } from "../../src/lib/firebase";
import { adminUpsertCommitteeDef, adminUpsertDepartmentDef } from "../../src/codes/orgs";
import { prepareEnsurePositionAccount } from "../../src/accounts/contract";
import { resetEmulators } from "../helpers";
import { adminReq, financeReq, reason, seedCommittee } from "./fixtures";

const upC = adminUpsertCommitteeDef.handler;
const upD = adminUpsertDepartmentDef.handler;

describe("committees and departments (design 4.2, 5.1, 5.2)", () => {
  beforeEach(async () => {
    await resetEmulators();
    vi.mocked(prepareEnsurePositionAccount).mockClear();
  });

  it("creates a committee with its chair account and a department with its dept account", async () => {
    const r = await upC(await adminReq({ mode: "create", code: "22", name: "청소년위원회", slug: "Youth" }));
    expect(r).toMatchObject({ action: "created", accountId: "youth-chair" });
    expect((await db.doc("committees/22").get()).data()).toMatchObject({
      slug: "youth", chairId: "youth-chair", claimable: true, active: true, status: "active", sortOrder: 22,
    });
    expect(prepareEnsurePositionAccount).toHaveBeenCalledWith(expect.anything(), {
      accountId: "youth-chair", accountType: "chair", scopeCode: "22", label: "청소년위원회 위원장",
    });
    expect((await db.doc("users/youth-chair").get()).data()).toMatchObject({ status: "unregistered", accountType: "chair" });

    await upD(await adminReq({ mode: "create", code: "22.1", name: "청소년부", slug: "youth-group" }));
    expect((await db.doc("departments/22.1").get()).data()).toMatchObject({
      committeeCode: "22", leaderId: "youth-group", redirect: null, redirectVersion: 0, sortOrder: 1,
    });
    expect((await db.doc("users/youth-group").get()).data()).toMatchObject({ accountType: "dept", scopeCode: "22.1", label: "청소년부 부장" });
    const audits = await db.collection("auditLogs").get();
    expect(audits.docs.map((d) => d.data().action).sort()).toEqual(["code.committee.create", "code.department.create"]);

    expect(await reason(upC(await adminReq({ mode: "create", code: "22", name: "x", slug: "other" })))).toBe("code_exists");
    expect(await reason(upD(await adminReq({ mode: "create", code: "23.1", name: "x", slug: "abc" })))).toBe("committee_not_found");
  });

  it("guards slugs and account ids", async () => {
    await seedCommittee("10", "evangelism");
    expect(await reason(upC(await adminReq({ mode: "create", code: "30", name: "x" })))).toBe("slug_required");
    expect(await reason(upC(await adminReq({ mode: "create", code: "30", name: "x", slug: "bad_slug" })))).toBe("slug_format");
    expect(await reason(upC(await adminReq({ mode: "create", code: "30", name: "x", slug: "admin" })))).toBe("slug_reserved");
    expect(await reason(upD(await adminReq({ mode: "create", code: "10.5", name: "x", slug: "finance" })))).toBe("slug_reserved");
    expect(await reason(upD(await adminReq({ mode: "create", code: "10.5", name: "x", slug: "evangelism-chair" })))).toBe("slug_reserved");
    expect(await reason(upC(await adminReq({ mode: "create", code: "30", name: "x", slug: "evangelism" })))).toBe("slug_taken");
    // An existing account of another position with the same id.
    await db.doc("users/media").set({ accountId: "media", accountType: "dept", scopeCode: "2.3", status: "active" });
    expect(await reason(upD(await adminReq({ mode: "create", code: "10.5", name: "x", slug: "media" })))).toBe("account_id_taken");
    expect((await db.doc("departments/10.5").get()).exists).toBe(false);
    expect(await reason(upD(await financeReq({ mode: "create", code: "10.5", name: "x", slug: "abc" })))).toBe("wrong_account_type");
  });

  it("handles not-claimable orgs without an account, and creates it when made claimable", async () => {
    await upC(await adminReq({ mode: "create", code: "1", name: "교역자 및 직원", claimable: false }));
    expect((await db.doc("committees/1").get()).data()).toMatchObject({ chairId: null, claimable: false, slug: "" });
    expect(prepareEnsurePositionAccount).not.toHaveBeenCalled();
    await upD(await adminReq({ mode: "create", code: "1.1", name: "사례비", claimable: false }));
    expect((await db.doc("departments/1.1").get()).data()).toMatchObject({ leaderId: null });

    expect(await reason(upC(await adminReq({ mode: "update", code: "1", claimable: true })))).toBe("slug_required");
    const r = await upC(await adminReq({ mode: "update", code: "1", claimable: true, slug: "staff" }));
    expect(r).toMatchObject({ action: "updated", accountId: "staff-chair" });
    expect((await db.doc("committees/1").get()).data()).toMatchObject({ chairId: "staff-chair", slug: "staff", claimable: true });
    expect((await db.doc("users/staff-chair").get()).exists).toBe(true);

    expect(await reason(upC(await adminReq({ mode: "update", code: "1", slug: "other" })))).toBe("slug_immutable");
    await upC(await adminReq({ mode: "update", code: "1", name: "교역자" }));
    expect((await db.doc("committees/1").get()).data()!.name).toBe("교역자");
  });

  it("reactivates only while closing, never after closed", async () => {
    await seedCommittee("10", "evangelism", { active: false, status: "closing" });
    await seedCommittee("11", "newcomer", { active: false, status: "closed" });
    await upC(await adminReq({ mode: "update", code: "10", reactivate: true }));
    expect((await db.doc("committees/10").get()).data()).toMatchObject({ active: true, status: "active" });
    expect(await reason(upC(await adminReq({ mode: "update", code: "11", reactivate: true })))).toBe("org_closed");
    // A department cannot be turned back on under an inactive committee.
    await db.doc("departments/11.1").set({
      code: "11.1", committeeCode: "11", name: "새가족 1부", slug: "newcomer-1", sortOrder: 1, claimable: true,
      active: false, status: "closing", leaderId: "newcomer-1", redirectVersion: 0, redirect: null,
    });
    expect(await reason(upD(await adminReq({ mode: "update", code: "11.1", reactivate: true })))).toBe("committee_inactive");
    expect(await reason(upD(await adminReq({ mode: "create", code: "11.2", name: "x", slug: "newcomer-2" })))).toBe("committee_inactive");
  });
});
