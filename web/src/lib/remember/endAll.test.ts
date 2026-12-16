// 9.10.2 D3 all / D6 runner: a session refusal after an unknown result ends the run (no resends), and a request id
// without a final answer is kept per target so a reopened dialog resends the same id (G).
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(public code: string, public reason: string, message = reason) {
      super(message);
    }
  }
  return { ApiError, n: 0 };
});
const { ApiError } = h;
vi.mock("../api", () => ({ ApiError: h.ApiError, call: vi.fn() }));
vi.mock("./device", () => ({ isUnknownResult: (e: unknown) => !(e instanceof h.ApiError) || e.code === "functions/unavailable" }));
vi.mock("./authSync", () => ({ randomB64: () => `id${++h.n}` }));

import { adminEndAllScope, clearAllEndAll, runEndAll, unresolvedEndAll } from "./endAll";

class MemStorage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

const REFUSALS = new Set(["session_released", "session_expired", "login_not_active"]);
const isRefusal = (e: unknown) => e instanceof ApiError && REFUSALS.has(e.reason);
const offline = () => new ApiError("functions/unavailable", "functions/unavailable");

function runner(scope: string, answers: (() => unknown)[], own = false) {
  const sent: string[] = [];
  const run = runEndAll({
    scope,
    fresh: false,
    own,
    isRefusal,
    onChecking: () => undefined,
    prepare: async () => undefined,
    execute: async (id) => {
      sent.push(id);
      const a = answers.shift();
      const v = a ? a() : undefined;
      if (v instanceof Error) throw v;
      return (v ?? { state: "done" }) as { state: string };
    },
  });
  return { run, sent };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("sessionStorage", new MemStorage());
  h.n = 0;
});

describe("finding 8: a session refusal after an unknown result", () => {
  it("returns refused at once instead of resending up to 6 times", async () => {
    const { run, sent } = runner("admin:a:u", [offline, () => new ApiError("unauthenticated", "session_expired")]);
    const p = run;
    await vi.runAllTimersAsync();
    const r = await p;
    expect(r.kind).toBe("refused");
    expect(sent).toEqual(["id1", "id1"]);
    expect(unresolvedEndAll("admin:a:u")).toBe(false);
  });

  it("own all keeps session_released after an unknown result as released_unconfirmed", async () => {
    const { run } = runner("own:u", [offline, () => new ApiError("unauthenticated", "session_released")], true);
    await vi.runAllTimersAsync();
    expect((await run).kind).toBe("released_unconfirmed");
  });
});

describe("finding 9: unresolved request ids per target", () => {
  it("an unknown result keeps the id for its target; another target does not overwrite it; reopening resends it", async () => {
    const a = adminEndAllScope("acct-a", "uid-a");
    const b = adminEndAllScope("acct-b", "uid-b");
    const first = runner(a, Array.from({ length: 6 }, () => offline));
    await vi.runAllTimersAsync();
    expect((await first.run).kind).toBe("unknown");
    expect(unresolvedEndAll(a)).toBe(true);

    const other = runner(b, [() => ({ state: "done" })]);
    await vi.runAllTimersAsync();
    expect((await other.run).kind).toBe("done");
    expect(other.sent).toEqual(["id2"]);
    expect(unresolvedEndAll(b)).toBe(false);
    expect(unresolvedEndAll(a)).toBe(true);

    // the dialog for target a is opened again: the same id goes out, and the final answer drops it
    const again = runner(a, [() => ({ state: "done" })]);
    await vi.runAllTimersAsync();
    expect((await again.run).kind).toBe("done");
    expect(again.sent).toEqual(["id1"]);
    expect(unresolvedEndAll(a)).toBe(false);
  });

  it("logout drops every kept id of the tab", async () => {
    const a = adminEndAllScope("acct-a", "uid-a");
    const first = runner(a, Array.from({ length: 6 }, () => offline));
    await vi.runAllTimersAsync();
    await first.run;
    sessionStorage.setItem("epcReleaseAll", "{}");
    clearAllEndAll();
    expect(unresolvedEndAll(a)).toBe(false);
    expect(sessionStorage.getItem("epcReleaseAll")).toBeNull();
  });
});
