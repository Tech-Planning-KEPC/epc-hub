import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { getPublicCodesDef, clearPublicCodesCache } from "../../src/codes/publicCodes";
import { adminListCodesDef } from "../../src/codes/list";
import { APP_SETTINGS_DEFAULTS } from "../../src/lib/settings";
import { parseCodesCsv, parseCsvLine, seedCodes } from "../../../scripts/seed-codes.ts";
import { seedSettings, SETTINGS_APP_DEFAULTS } from "../../../scripts/seed-settings.ts";
import { resetEmulators, fakeRequest, anonToken, seedActiveAccount, staffToken } from "../helpers";
import { adminReq, financeReq, reason } from "./fixtures";

const ROOT = resolve(__dirname, "../../..");
const rows = parseCodesCsv(readFileSync(resolve(ROOT, "seed/account-codes.csv"), "utf8"));

describe("seed scripts (design 4.1, 5.9, appendix A)", () => {
  beforeAll(resetEmulators);

  it("parses the public seed: 17 committees, 55 departments, 319 items, all with accounts", () => {
    const n = (l: string) => rows.filter((r) => r.level === l).length;
    expect([n("committee"), n("department"), n("item")]).toEqual([17, 55, 319]);
    expect(rows.find((r) => r.code === "16.101")!.name).toBe("장소사용료 (1박, 숙식)");
    expect(parseCsvLine('a,"b ""c"", d",e')).toEqual(["a", 'b "c", d', "e"]);
    expect(() => parseCodesCsv("level,code,parent,name,claimable,account_id\nitem,10.11,10.1,x,Y,\n")).toThrow();
  });

  it("seeds idempotently and keeps live state (usedCount, renames, active)", async () => {
    const r1 = await seedCodes(db, rows);
    expect(r1.created).toBe(391);
    expect((await db.doc("committees/10").get()).data()).toMatchObject({ slug: "evangelism", chairId: "evangelism-chair", status: "active" });
    expect((await db.doc("departments/10.1").get()).data()).toMatchObject({ slug: "new-life-evangelism", leaderId: "new-life-evangelism", committeeCode: "10" });
    await db.doc("itemCodes/10.102").update({ usedCount: 4, name: "바꾼 이름", active: false });
    const r2 = await seedCodes(db, rows);
    expect(r2).toMatchObject({ created: 0, renamed: 0, unchanged: 391 });
    expect((await db.doc("itemCodes/10.102").get()).data()).toMatchObject({ usedCount: 4, name: "바꾼 이름", active: false });
    const r3 = await seedCodes(db, rows, { updateNames: true });
    expect(r3.renamed).toBe(1);
    expect((await db.doc("itemCodes/10.102").get()).data()).toMatchObject({ usedCount: 4, active: false });
  });

  it("creates settings docs only when missing, with the server defaults", async () => {
    expect(SETTINGS_APP_DEFAULTS).toEqual(APP_SETTINGS_DEFAULTS);
    await db.doc("roles/finance").set({ activeAccounts: 1, openWork: 2 });
    const r = await seedSettings(db);
    expect(r.created.sort()).toEqual(["settings/admins", "settings/app", "settings/mail"]);
    expect((await db.doc("roles/finance").get()).data()).toEqual({ activeAccounts: 1, openWork: 2 });
    expect((await db.doc("settings/admins").get()).data()).toEqual({ active: [] });
    expect((await db.doc("settings/mail").get()).data()).toEqual({ version: 0, active: null, pending: null, previous: null });
    expect((await db.doc("settings/app").get()).data()).toMatchObject({ churchName: "임마누엘장로교회", timeZone: "America/Los_Angeles" });
    expect((await seedSettings(db)).created).toEqual([]);
  });

  it("never overwrites a configured settings/mail or a real admin list; repairs a malformed admins doc", async () => {
    const mail = { version: 3, active: { fromAddress: "a@kepc.org", fromName: "x", smtpUser: "a@kepc.org", secretVersion: 2 }, pending: null, previous: null };
    await db.doc("settings/mail").set(mail);
    await db.doc("settings/admins").set({ active: ["admin"] });
    expect((await seedSettings(db)).repaired).toEqual([]);
    expect((await db.doc("settings/mail").get()).data()).toEqual(mail);
    expect((await db.doc("settings/admins").get()).data()).toEqual({ active: ["admin"] });

    await db.doc("settings/admins").set({ note: "broken" });
    const dry = await seedSettings(db, { dryRun: true });
    expect(dry.repaired).toEqual(["settings/admins"]);
    expect((await db.doc("settings/admins").get()).data()).toEqual({ note: "broken" });
    expect((await seedSettings(db)).repaired).toEqual(["settings/admins"]);
    expect((await db.doc("settings/admins").get()).data()!.active).toEqual([]);
  });
});

describe("getPublicCodes / adminListCodes (design 4.1, 10.2)", () => {
  beforeAll(async () => {
    await resetEmulators();
    await seedCodes(db, rows);
    await db.doc("committees/11").update({ active: false, status: "closing" }); // hides its departments and items
    await db.doc("departments/10.2").update({ claimable: false });
    await db.doc("itemCodes/10.103").update({ active: false });
    await db.doc("itemCodes/10.102").update({ claimable: false });
    clearPublicCodesCache();
  });

  it("returns only claimable + active codes, code and name only, no login needed", async () => {
    const r = await getPublicCodesDef.handler(fakeRequest({}, null));
    expect(r.committees.map((c) => c.code)).not.toContain("11");
    expect(r.committees[0]).toEqual({ code: "2", name: "예배위원회" });
    // Flat shape linked by committeeCode/departmentCode: what web/src/pages/claimant/lib/codes.ts normalizeCodes reads.
    expect(Object.keys(r.departments[0]).sort()).toEqual(["code", "committeeCode", "name"]);
    expect(Object.keys(r.items[0]).sort()).toEqual(["code", "departmentCode", "name"]);
    expect(r.departments.every((d) => r.committees.some((c) => c.code === d.committeeCode))).toBe(true);
    expect(r.items.every((i) => r.departments.some((d) => d.code === i.departmentCode))).toBe(true);
    // 11 is closing; 10 has nothing left (10.1's two items hidden, 10.2 not claimable), so it is left out too.
    expect(r.committees).toHaveLength(15);
    expect(r.committees.map((c) => c.code)).not.toContain("10");
    expect(r.departments.map((d) => d.code)).not.toContain("10.2");
    expect(r.departments.some((d) => d.committeeCode === "11")).toBe(false);
    const items = r.items.map((i) => i.code);
    expect(items).not.toContain("10.103");
    expect(items).not.toContain("10.102");
    expect(items.some((c) => c.startsWith("11."))).toBe(false);
    expect(items.some((c) => c.startsWith("10.2"))).toBe(false);
    expect(Object.keys(r.items[0]).sort()).toEqual(["code", "departmentCode", "name"]);
    // Anonymous claimants get the same list.
    const r2 = await getPublicCodesDef.handler(fakeRequest({}, anonToken("anon-1")));
    expect(r2.items.length).toBe(r.items.length);
  });

  it("lists everything for finance, plus account status for admins", async () => {
    await seedActiveAccount("evangelism-chair", "chair", "10", { holderName: "홍길동" });
    const f = await adminListCodesDef.handler(await financeReq({}));
    expect(f.items).toHaveLength(319);
    expect(f.items.find((i) => i.code === "10.103")).toMatchObject({ active: false, usedCount: 0 });
    expect(f.committees.find((c) => c.code === "11")).toMatchObject({ status: "closing", active: false });
    expect(f.accounts).toBeUndefined();
    const a = await adminListCodesDef.handler(await adminReq({}));
    expect(a.accounts!["evangelism-chair"]).toMatchObject({ status: "active", holderName: "홍길동" });
    const chairUid = (await db.doc("users/evangelism-chair").get()).data()!.authUid;
    expect(await reason(adminListCodesDef.handler(fakeRequest({}, staffToken(chairUid))))).toBe("wrong_account_type");
  });
});
