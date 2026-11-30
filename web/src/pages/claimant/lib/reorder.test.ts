import { describe, expect, it } from "vitest";
import { dropIndex, moveTo } from "./reorder";

const L = ["a", "b", "c", "d"];

describe("moveTo", () => {
  it("moves forward and backward", () => {
    expect(moveTo(L, 0, 3)).toEqual(["b", "c", "d", "a"]);
    expect(moveTo(L, 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveTo(L, 1, 2)).toEqual(["a", "c", "b", "d"]);
  });
  it("returns the same array for no-op or invalid moves", () => {
    expect(moveTo(L, 2, 2)).toBe(L);
    expect(moveTo(L, -1, 2)).toBe(L);
    expect(moveTo(L, 4, 0)).toBe(L);
  });
  it("clamps the target", () => {
    expect(moveTo(L, 1, 99)).toEqual(["a", "c", "d", "b"]);
    expect(moveTo(L, 2, -5)).toEqual(["c", "a", "b", "d"]);
  });
  it("does not mutate the input", () => {
    const src = [...L];
    moveTo(src, 0, 3);
    expect(src).toEqual(L);
  });
});

describe("dropIndex", () => {
  const drop = (from: number, over: number, after: boolean) => moveTo(L, from, dropIndex(from, over, after));
  it("drops before / after a later card", () => {
    expect(drop(0, 2, false)).toEqual(["b", "a", "c", "d"]);
    expect(drop(0, 2, true)).toEqual(["b", "c", "a", "d"]);
    expect(drop(0, 3, true)).toEqual(["b", "c", "d", "a"]);
  });
  it("drops before / after an earlier card", () => {
    expect(drop(3, 0, false)).toEqual(["d", "a", "b", "c"]);
    expect(drop(3, 0, true)).toEqual(["a", "d", "b", "c"]);
  });
  it("is a no-op when dropped on itself or its own edge neighbour", () => {
    expect(drop(1, 1, false)).toBe(L);
    expect(drop(1, 1, true)).toBe(L);
    expect(drop(1, 0, true)).toBe(L);
    expect(drop(1, 2, false)).toBe(L);
  });
});
