import { describe, expect, it } from "vitest";
import { createSeq, findItem, isExpired, listIsEmpty, msLeft, rowSub, stepsLabel, visibleGroups, type MyClaimItem, type MyClaimsList } from "./model";

const item = (claimId: string, extra: Partial<MyClaimItem> = {}): MyClaimItem => ({
  claimId, claimNo: `2026-${claimId}`, submittedAt: Date.UTC(2026, 11, 1, 20), committeeName: "예배위원회",
  departmentName: "예배부", totalCents: 1000, status: "dept_review", round: 1, token: `t-${claimId}`, ...extra,
});
const list = (g: Partial<MyClaimsList["groups"]>): MyClaimsList => ({ expiresAt: 0, more: false, groups: { todo: [], active: [], done: [], ...g } });

describe("my claims list helpers", () => {
  it("shows groups in order and hides empty ones", () => {
    const l = list({ done: [item("c")], todo: [item("a", { status: "rejected" })] });
    expect(visibleGroups(l).map((g) => g.title)).toEqual(["할 일 있음", "끝난 청구"]);
    expect(listIsEmpty(l)).toBe(false);
    expect(listIsEmpty(list({}))).toBe(true);
    expect(visibleGroups(list({}))).toEqual([]);
  });

  it("finds an item in any group", () => {
    const l = list({ active: [item("b")], done: [item("c")] });
    expect(findItem(l, "c")?.token).toBe("t-c");
    expect(findItem(l, "x")).toBeNull();
    expect(findItem(null, "c")).toBeNull();
  });

  it("expiry", () => {
    expect(isExpired(1000, 999)).toBe(false);
    expect(isExpired(1000, 1000)).toBe(true);
    expect(isExpired(null, 5)).toBe(false);
    expect(msLeft(1000, 400)).toBe(600);
    expect(msLeft(1000, 4000)).toBe(0);
  });

  it("row sub line with church-time date and round", () => {
    expect(rowSub(item("a"))).toBe("예배위원회 · 12월 1일");
    expect(rowSub(item("a", { round: 2 }))).toBe("예배위원회 · 12월 1일 · 2회차");
  });

  it("steps label never repeats the badge text", () => {
    expect(stepsLabel("dept_review")).not.toContain("부장 승인 대기");
    expect(stepsLabel("rejected")).toBeNull();
    expect(stepsLabel("deposited")).toBe("완료");
  });

  it("sequence drops stale responses", () => {
    const s = createSeq();
    const a = s.next();
    const b = s.next();
    expect(s.isCurrent(a)).toBe(false);
    expect(s.isCurrent(b)).toBe(true);
    s.invalidate();
    expect(s.isCurrent(b)).toBe(false);
  });
});
