// Local common/leaked password blocklist (design 8.3.0 I5, 9.5 3): min length stays 6, the list is local only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { passwordProblem } from "../../src/accounts/model";
import { blocklistSize, isBlockedPassword } from "../../src/accounts/passwordBlocklist";

describe("password blocklist", () => {
  it("holds tens of thousands of 6-16 character entries", () => {
    expect(blocklistSize()).toBeGreaterThan(50_000);
  });
  it("refuses well-known leaked passwords, case-insensitively", () => {
    for (const p of ["football", "baseball1", "trustno1", "Superman", "PRINCESS", "michael1", "liverpool", "zaq12wsx", "1qazxsw2"]) {
      expect(isBlockedPassword(p)).toBe(true);
      expect(passwordProblem(p, "finance-chair")).toBe("password_too_common");
    }
  });
  it("keeps church-specific entries", () => {
    for (const p of ["kepc1234", "Church2026", "hallelujah", "jesus123"]) expect(passwordProblem(p, "x-dept")).toBe("password_too_common");
  });
  it("accepts uncommon passwords and short phrases", () => {
    for (const p of ["blue7k", "tiger-lamp-42", "first new phrase", "Chair-pass-2026!", "mz9!qv"]) {
      expect(passwordProblem(p, "finance-chair")).toBeNull();
    }
  });
  it("still applies length, repeat, sequence and account-code rules", () => {
    expect(passwordProblem("blue7", "x-dept")).toBe("password_too_short");
    expect(passwordProblem("q".repeat(129), "x-dept")).toBe("password_too_long");
    expect(passwordProblem("zzzzzzzzzzzzzzzzzzz", "x-dept")).toBe("password_too_common");
    expect(passwordProblem("4567890123", "x-dept")).toBe("password_too_common");
    expect(passwordProblem("my-finance-chair-x", "finance-chair")).toBe("password_contains_id");
  });
  it("never reaches the network: the blocklist module only imports its local data", () => {
    const src = readFileSync(resolve(__dirname, "../../src/accounts/passwordBlocklist.ts"), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./passwordBlocklistData"]);
  });
});
