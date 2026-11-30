import { beforeEach, describe, expect, it } from "vitest";
import { db, FieldValue } from "../../src/lib/firebase";
import { upsertItemCodeDef, deleteItemCodeDef } from "../../src/codes/itemCodes";
import { resetEmulators, fakeRequest, seedActiveAccount, staffToken } from "../helpers";
import { adminReq, financeReq, reason, seedCommittee, seedDepartment, seedItem } from "./fixtures";

const upsert = upsertItemCodeDef.handler;
const del = deleteItemCodeDef.handler;

describe("item codes (design 4.2)", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedCommittee("10", "evangelism");
    await seedDepartment("10.1", "new-life-evangelism");
    await seedDepartment("10.2", "training-support", { active: false, status: "closing" });
  });

  it("validates the code format against the chosen department", async () => {
    const mk = (code: string, departmentCode = "10.1") => financeReq({ mode: "create", departmentCode, code, name: "새 항목" });
    expect(await reason(upsert(await mk("10.11")))).toBe("item_code_format"); // only one digit after the department
    expect(await reason(upsert(await mk("10.201")))).toBe("item_code_format"); // other department's prefix
    expect(await reason(upsert(await mk("10.1a1")))).toBe("item_code_format");
    expect(await reason(upsert(await mk("10.201", "10.2")))).toBe("department_inactive");
    expect(await reason(upsert(await mk("9.101", "9.1")))).toBe("department_not_found");

    const ok = await upsert(await mk("10.105"));
    expect(ok).toMatchObject({ action: "created" });
    const doc = (await db.doc("itemCodes/10.105").get()).data()!;
    expect(doc).toMatchObject({ departmentCode: "10.1", committeeCode: "10", usedCount: 0, active: true, claimable: true, createdBy: "finance" });

    // Duplicates are rejected, inactive ones too (they are turned back on instead).
    await seedItem("10.106", { active: false });
    expect(await reason(upsert(await mk("10.105")))).toBe("item_code_exists");
    expect(await reason(upsert(await mk("10.106")))).toBe("item_code_exists");
    const audits = await db.collection("auditLogs").where("action", "==", "code.item.create").get();
    expect(audits.size).toBe(1);
  });

  it("renames, hides, and reactivates", async () => {
    await seedItem("10.102", { active: false, usedCount: 2 });
    await upsert(await financeReq({ mode: "update", code: "10.102", name: "  VIP   집회 ", active: true, claimable: false }));
    const d = (await db.doc("itemCodes/10.102").get()).data()!;
    expect(d).toMatchObject({ name: "VIP 집회", active: true, claimable: false, usedCount: 2 });
    expect(await upsert(await financeReq({ mode: "update", code: "10.102", name: "VIP 집회" }))).toMatchObject({ action: "unchanged" });
    expect(await reason(upsert(await financeReq({ mode: "update", code: "10.199", name: "x" })))).toBe("item_code_not_found");
  });

  it("deletes unused codes and only deactivates used ones", async () => {
    await seedItem("10.101");
    await seedItem("10.102", { usedCount: 3 });
    expect(await del(await financeReq({ code: "10.101" }))).toMatchObject({ action: "deleted" });
    expect((await db.doc("itemCodes/10.101").get()).exists).toBe(false);
    expect(await del(await financeReq({ code: "10.102" }))).toMatchObject({ action: "deactivated", usedCount: 3 });
    expect((await db.doc("itemCodes/10.102").get()).data()).toMatchObject({ active: false, usedCount: 3, name: "항목 10.102" });
    expect(await del(await financeReq({ code: "10.102" }))).toMatchObject({ action: "already_inactive" });
  });

  it("delete and a concurrent submit never both win (same item doc in both transactions)", async () => {
    for (let n = 0; n < 5; n++) {
      await seedItem("10.103");
      // Minimal stand-in for submitClaim's item check: must be active, then usedCount +1.
      const submit = db
        .runTransaction(async (tx) => {
          const ref = db.doc("itemCodes/10.103");
          const s = await tx.get(ref);
          if (!s.exists || !s.data()!.active) throw new Error("item_unavailable");
          tx.update(ref, { usedCount: FieldValue.increment(1) });
        })
        .then(() => "submitted", () => "refused");
      const [sub, d] = await Promise.all([submit, del(await financeReq({ code: "10.103" }))]);
      const after = await db.doc("itemCodes/10.103").get();
      if (sub === "submitted") {
        // Submit committed first -> delete saw usedCount 1 and only deactivated, OR delete first and submit refused.
        expect(d.action).toBe("deactivated");
        expect(after.data()).toMatchObject({ usedCount: 1, active: false });
      } else {
        expect(d.action).toBe("deleted");
        expect(after.exists).toBe(false);
      }
      await db.doc("itemCodes/10.103").delete();
    }
  });

  it("allows finance only and re-checks the login inside the transaction", async () => {
    await seedItem("10.101");
    expect(await reason(del(await adminReq({ code: "10.101" })))).toBe("wrong_account_type");
    const chairUid = await seedActiveAccount("evangelism-chair", "chair", "10");
    expect(await reason(del(fakeRequest({ code: "10.101" }, staffToken(chairUid))))).toBe("wrong_account_type");
    expect(await reason(del(fakeRequest({ code: "10.101" }, null)))).toBe("unauthenticated");
    // Login link revoked (9.12): authAccounts still active but users.authUid moved -> refused at commit.
    const req = await financeReq({ code: "10.101" });
    await db.doc("users/finance").update({ authUid: "someone-else" });
    expect(await reason(del(req))).toBe("login_not_active");
    expect((await db.doc("itemCodes/10.101").get()).exists).toBe(true);
  });
});
