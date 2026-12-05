import { describe, expect, it } from "vitest";
import { accountSelection, mergeResetResults, resumableReset, type ResetRow } from "./accountBulk";

describe("admin account selection", () => {
  it("keeps selections outside a filter and returns visible IDs for clearing hidden selections", () => {
    const selected = new Set(["dept-1", "chair-1"]);
    expect(accountSelection([{ accountId: "dept-1" }], selected)).toEqual({
      visible: ["dept-1"], hiddenCount: 1, allVisible: true,
    });
    expect(accountSelection([], selected)).toEqual({ visible: [], hiddenCount: 2, allVisible: false });
    expect([...selected]).toEqual(["dept-1", "chair-1"]);
  });
});

describe("admin account reset continuation", () => {
  const first: ResetRow[] = [
    { accountId: "done", outcome: "reset" },
    { accountId: "skipped", outcome: "skipped" },
    { accountId: "auth", outcome: "failed", reason: "reset_incomplete" },
    { accountId: "signature", outcome: "failed", reason: "signature_ledger_pending" },
    { accountId: "denied", outcome: "failed", reason: "forbidden" },
  ];

  it("holds completed results while merging only accounts that the server asked to resume", () => {
    expect(first.filter(resumableReset).map((row) => row.accountId)).toEqual(["auth", "signature"]);
    const confirmed: ResetRow = { accountId: "auth", outcome: "reset" };
    const result = mergeResetResults(first, [confirmed, { accountId: "done", outcome: "failed" }]);
    expect(result).toEqual([first[0], first[1], confirmed, first[3], first[4]]);
    expect(result.filter(resumableReset).map((row) => row.accountId)).toEqual(["signature"]);
  });
});
