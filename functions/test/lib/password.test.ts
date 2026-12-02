// Password rule (design 9.5 3, user decision 2026-12-01): 6+ characters, common/sequential/id passwords refused.
import { describe, expect, it } from "vitest";
import { passwordProblem } from "../../src/accounts/model";

describe("passwordProblem", () => {
  it("accepts 6+ characters, refuses 5", () => {
    expect(passwordProblem("blue7k", "finance-chair")).toBeNull();
    expect(passwordProblem("blue7", "finance-chair")).toBe("password_too_short");
  });
  it("refuses common, repeated and sequential short passwords", () => {
    for (const p of ["123456", "qwerty", "password", "abc123", "church1"]) expect(passwordProblem(p, "x-dept")).toBe("password_too_common");
    expect(passwordProblem("777777", "x-dept")).toBe("password_too_common");
    expect(passwordProblem("345678", "x-dept")).toBe("password_too_common");
    expect(passwordProblem("abcdefg", "x-dept")).toBe("password_too_common");
  });
  it("refuses a password containing the account code", () => {
    expect(passwordProblem("my-finance-chair", "finance-chair")).toBe("password_contains_id");
  });
});
