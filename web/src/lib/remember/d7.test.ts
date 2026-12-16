// 9.10.2 D7: the new uid's login address comes from the server (done answer / recovery lookup), so the new uid login
// works after a reload mid-change and on the must-change screen (no login id there).
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { name: string; data: unknown }[] = [];
const answers: Record<string, unknown> = {};
vi.mock("../api", () => ({
  call: vi.fn(async (name: string, data: unknown) => {
    calls.push({ name, data });
    return answers[name];
  }),
}));
const signIns: string[] = [];
vi.mock("./staffAuthOps", () => ({
  preparedSignIn: vi.fn(async (email: string) => {
    signIns.push(email);
    return { kind: "user", user: { uid: "new" }, session: { prepared: { dispose: async () => undefined } } };
  }),
  commitLogin: vi.fn(async () => undefined),
  currentLineage: () => ({ uid: "new", seq: 9 }),
}));
vi.mock("./authSync", () => ({
  randomB64: () => "r".repeat(43),
  readAuthRecord: () => null,
  sdkPersistence: () => "session",
  sha256Hex: async (s: string) => `h:${s}`,
  withAuthLock: async <T>(fn: () => T | Promise<T>) => fn(),
}));
vi.mock("./records", () => ({ dropUid: (a: unknown) => a, holdingRecord: () => null, readRecords: () => ({}), updateRecords: () => undefined }));

import { beginD7, checkD7, d7LoginEmail, finishD7, readD7, setD7OpId, usableLoginEmail } from "./d7";

class MemStorage {
  private m = new Map<string, string>();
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

const EMAIL = "newuid123@accounts.invalid";
const begin = (loginId: string | null = null) => beginD7({ uid: "old", accountId: "dept-a", requestId: "req-12345678", loginId });

beforeEach(() => {
  vi.stubGlobal("sessionStorage", new MemStorage());
  vi.stubGlobal("localStorage", new MemStorage());
  calls.length = 0;
  signIns.length = 0;
  for (const k of Object.keys(answers)) delete answers[k];
});

describe("usableLoginEmail", () => {
  it("accepts only the internal login address shape", () => {
    expect(usableLoginEmail(EMAIL)).toBe(EMAIL);
    expect(usableLoginEmail("someone@gmail.com")).toBeNull();
    expect(usableLoginEmail("a b@accounts.invalid")).toBeNull();
    expect(usableLoginEmail("@accounts.invalid")).toBeNull();
    expect(usableLoginEmail(null)).toBeNull();
    expect(usableLoginEmail(42)).toBeNull();
  });
});

describe("D7 new login address", () => {
  it("the done answer's address is kept in the tab marker (not in the shared marker) and used without a login id", async () => {
    await begin(null);
    setD7OpId("op-1", EMAIL);
    expect(readD7()).toMatchObject({ opId: "op-1", loginEmail: EMAIL });
    expect(localStorage.getItem("epcD7Shared")).not.toContain(EMAIL);
    await finishD7(readD7()!, "new pass");
    expect(signIns).toEqual([EMAIL]);
    expect(calls.some((c) => c.name === "getLoginStage")).toBe(false);
    expect(readD7()).toBeNull(); // markers cleared
  });

  it("finding 2: reports the login it moved in, so a later failure signs out only that lineage", async () => {
    await begin(null);
    setD7OpId("op-1", EMAIL);
    const moved: unknown[] = [];
    await finishD7(readD7()!, "new pass", (l) => moved.push(l));
    expect(moved).toEqual([{ uid: "new", seq: 9 }]);
  });

  it("an open answer keeps no address; a later address is not overwritten by a missing one", async () => {
    await begin(null);
    setD7OpId("op-1", undefined);
    expect(readD7()?.loginEmail).toBeNull();
    setD7OpId("op-1", EMAIL);
    setD7OpId("op-1", null);
    expect(readD7()?.loginEmail).toBe(EMAIL);
  });

  it("after a reload: the recovery lookup's done result supplies the address (must-change: no login id)", async () => {
    const { marker } = await begin(null);
    answers.getCredentialOpResult = { state: "done", loginEmail: EMAIL };
    expect(await checkD7(marker)).toBe("done");
    expect(calls[0]).toEqual({ name: "getCredentialOpResult", data: { accountId: "dept-a", requestId: "req-12345678", recoverySecret: "r".repeat(43) } });
    // The screen still holds the marker read before the lookup: the address is found through the tab marker.
    expect(marker.loginEmail).toBeNull();
    expect(await d7LoginEmail(marker)).toBe(EMAIL);
    await finishD7(marker, "new pass");
    expect(signIns).toEqual([EMAIL]);
  });

  it("a non-done or malformed lookup result stores nothing", async () => {
    const { marker } = await begin(null);
    answers.getCredentialOpResult = { state: "open" };
    expect(await checkD7(marker)).toBe("open");
    answers.getCredentialOpResult = { state: "done", loginEmail: "evil@example.com" };
    expect(await checkD7(marker)).toBe("done");
    expect(readD7()?.loginEmail).toBeNull();
    await expect(finishD7(marker, "new pass")).rejects.toThrow("no_login");
    expect(signIns).toEqual([]);
  });

  it("falls back to the login id lookup when the server gave no address (old marker)", async () => {
    const { marker } = await begin("dept-a@epc.example");
    answers.getLoginStage = { stage: "password", email: EMAIL };
    expect(await d7LoginEmail(marker)).toBe(EMAIL);
    expect(calls.at(-1)).toEqual({ name: "getLoginStage", data: { loginId: "dept-a@epc.example" } });
  });
});
