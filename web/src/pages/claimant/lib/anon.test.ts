// First-screen preparation states (design.md 8.1 첫 화면 표시, 14장 "첫 화면").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/firebase", () => ({ auth: {} }));
vi.mock("firebase/auth", () => ({ signInAnonymously: vi.fn() }));

import { createDraftPreparer, newPrepareRequestId, StaffSessionError, type PrepState } from "./anon";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("createDraftPreparer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const states: PrepState[] = [];
    const calls: { id: string; d: ReturnType<typeof deferred<string>> }[] = [];
    const p = createDraftPreparer({
      requestId: "p_fixedrequest01",
      prepare: (id) => {
        const d = deferred<string>();
        calls.push({ id, d });
        return d.promise;
      },
      onState: (s) => states.push(s),
    });
    return { p, states, calls, phases: () => states.map((s) => s.phase) };
  }

  it("preparing → slow at 5 s → stalled at 20 s, then ready with the draft", async () => {
    const t = setup();
    t.p.start();
    expect(t.phases()).toEqual(["preparing"]);
    vi.advanceTimersByTime(4_999);
    expect(t.phases()).toEqual(["preparing"]);
    vi.advanceTimersByTime(1);
    expect(t.phases()).toEqual(["preparing", "slow"]);
    vi.advanceTimersByTime(15_000);
    expect(t.phases()).toEqual(["preparing", "slow", "stalled"]);
    t.calls[0].d.resolve("d_abc");
    await vi.waitFor(() => expect(t.states.at(-1)).toEqual({ phase: "ready", draftId: "d_abc" }));
  });

  it("retry while a request is in flight keeps waiting for it (no second request)", async () => {
    const t = setup();
    t.p.start();
    vi.advanceTimersByTime(20_000);
    t.p.start(); // [다시 시도]
    expect(t.calls).toHaveLength(1);
    expect(t.phases().at(-1)).toBe("preparing");
    vi.advanceTimersByTime(5_000);
    expect(t.phases().at(-1)).toBe("slow"); // timers restarted for the retry
    t.calls[0].d.resolve("d_one");
    await vi.waitFor(() => expect(t.states.at(-1)?.draftId).toBe("d_one"));
  });

  it("after an error the retry sends a new request with the same prepare-request id", async () => {
    const t = setup();
    t.p.start();
    t.calls[0].d.reject(new Error("network"));
    await vi.waitFor(() => expect(t.phases().at(-1)).toBe("error"));
    vi.advanceTimersByTime(30_000);
    expect(t.phases().at(-1)).toBe("error"); // no late slow/stalled after the failure
    t.p.start();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1].id).toBe(t.calls[0].id);
    t.calls[1].d.resolve("d_same");
    await vi.waitFor(() => expect(t.states.at(-1)).toEqual({ phase: "ready", draftId: "d_same" }));
    t.p.start(); // ready: nothing more
    expect(t.calls).toHaveLength(2);
  });

  it("a staff session is reported as staff; disposed preparers stay silent", async () => {
    const t = setup();
    t.p.start();
    t.calls[0].d.reject(new StaffSessionError("staff_session"));
    await vi.waitFor(() => expect(t.phases().at(-1)).toBe("staff"));

    const u = setup();
    u.p.start();
    u.p.dispose();
    u.calls[0].d.resolve("d_late");
    vi.useRealTimers();
    await flush();
    expect(u.phases()).toEqual(["preparing"]);
  });
});

describe("newPrepareRequestId", () => {
  it("matches the server format and differs per screen", () => {
    const a = newPrepareRequestId();
    expect(a).toMatch(/^p_[A-Za-z0-9_-]{10,40}$/);
    expect(newPrepareRequestId()).not.toBe(a);
  });
});
