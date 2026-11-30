import { beforeAll, describe, expect, it } from "vitest";
import { resetEmulators, seedActiveAccount, fakeRequest, staffToken } from "./helpers";
import { requireStaff } from "../src/lib/session";
import { signToken, verifyToken, expIn } from "../src/lib/links";
import { parseDollarsToCents } from "../src/shared/money";
import { addDays } from "../src/shared/time";

describe("scaffold smoke", () => {
  beforeAll(resetEmulators);

  it("validates an active staff session and rejects admin without TOTP", async () => {
    const uid = await seedActiveAccount("finance", "finance", null);
    const s = await requireStaff(fakeRequest({}, staffToken(uid)));
    expect(s.accountId).toBe("finance");
    const adminUid = await seedActiveAccount("admin", "admin", null);
    await expect(requireStaff(fakeRequest({}, staffToken(adminUid)))).rejects.toThrow(/totp_required/);
    await expect(requireStaff(fakeRequest({}, staffToken(adminUid, { totp: true })))).resolves.toBeTruthy();
  });

  it("signs and verifies tokens", () => {
    const t = signToken({ p: "view", exp: expIn(1), c: "claim1" });
    expect(verifyToken(t, "view")?.c).toBe("claim1");
    expect(verifyToken(t, "edit")).toBeNull();
    expect(verifyToken(t.slice(0, -2) + "xx", "view")).toBeNull();
  });

  it("parses money and dates", () => {
    expect(parseDollarsToCents("12.34")).toBe(1234);
    expect(parseDollarsToCents("1,000")).toBe(100000);
    expect(parseDollarsToCents("1.234")).toBeNull();
    expect(parseDollarsToCents("-1")).toBeNull();
    expect(addDays("2026-03-07", 1)).toBe("2026-03-08");
  });
});
