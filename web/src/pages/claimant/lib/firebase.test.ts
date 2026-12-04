import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeUser = { uid: string; isAnonymous: boolean };
const mocks = vi.hoisted(() => {
  const auth = { currentUser: null as FakeUser | null, authStateReady: vi.fn() };
  return {
    auth, check: vi.fn(), initApp: vi.fn(), initAuth: vi.fn(), signIn: vi.fn(), watch: vi.fn(),
    functions: { region: "emulator" }, call: vi.fn(),
  };
});

vi.mock("firebase/app", () => ({ initializeApp: mocks.initApp }));
vi.mock("firebase/auth", () => ({
  initializeAuth: mocks.initAuth,
  browserSessionPersistence: "session", inMemoryPersistence: "memory",
  connectAuthEmulator: vi.fn(), signInAnonymously: mocks.signIn, onAuthStateChanged: mocks.watch,
}));
vi.mock("firebase/functions", () => ({ getFunctions: () => mocks.functions, connectFunctionsEmulator: vi.fn() }));
vi.mock("../../../lib/firebaseConfig", () => ({ emulators: null, ensureAppCheck: mocks.check, firebaseConfig: {} }));
vi.mock("../../../lib/callable", () => ({ callOn: mocks.call, ApiError: Error }));

describe("claimant session", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    mocks.auth.currentUser = null;
    mocks.initApp.mockReturnValue({ name: "claimant" });
    mocks.initAuth.mockReturnValue(mocks.auth);
    mocks.auth.authStateReady.mockResolvedValue(undefined);
    mocks.call.mockResolvedValue("ok");
  });

  it("has its own app with App Check before Auth, and coalesces two initial anonymous logins", async () => {
    mocks.signIn.mockImplementation(async () => {
      mocks.auth.currentUser = { uid: "anon-a", isAnonymous: true };
      return { user: mocks.auth.currentUser };
    });
    const { ensureAnonymous } = await import("./firebase");

    await expect(Promise.all([ensureAnonymous(), ensureAnonymous()])).resolves.toEqual(["anon-a", "anon-a"]);
    expect(mocks.initApp).toHaveBeenCalledWith({}, "claimant");
    expect(mocks.initAuth).toHaveBeenCalledWith({ name: "claimant" }, { persistence: ["session", "memory"] });
    expect(mocks.check.mock.invocationCallOrder[0]).toBeLessThan(mocks.initAuth.mock.invocationCallOrder[0]);
    expect(mocks.signIn).toHaveBeenCalledTimes(1);
  });

  it("does not start anonymous sign-in for public or token-only functions", async () => {
    const { call } = await import("./api");

    await call("getPublicCodes");
    await call("getMyReceiptUrl", { token: "fixture", fileId: "fixture" });
    await call("confirmDeposit", { token: "fixture" });
    expect(mocks.auth.authStateReady).not.toHaveBeenCalled();
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.call).toHaveBeenCalledTimes(3);
  });

  it("discards a late result after UID replacement and resumes with a fresh owner only on retry", async () => {
    const { call } = await import("./api");
    const { ensureAnonymous, observeClaimantSessionLoss, retryClaimantSession } = await import("./firebase");
    mocks.auth.currentUser = { uid: "anon-a", isAnonymous: true };
    await ensureAnonymous();
    const lost = vi.fn();
    const unsubscribe = observeClaimantSessionLoss(lost);
    let finish!: (value: string) => void;
    mocks.call.mockReturnValue(new Promise((resolve) => { finish = resolve; }));

    const before = call("getDraftAttachmentState", { draftId: "previous" });
    const rejected = expect(before).rejects.toThrow("claimant_session_changed");
    await vi.waitFor(() => expect(mocks.call).toHaveBeenCalledTimes(1));
    mocks.auth.currentUser = { uid: "anon-b", isAnonymous: true };
    const onChange = mocks.watch.mock.calls[0][1] as (user: FakeUser) => void;
    onChange(mocks.auth.currentUser);
    await expect(ensureAnonymous()).rejects.toThrow("claimant_session_changed");
    retryClaimantSession();
    await expect(ensureAnonymous()).resolves.toBe("anon-b");

    finish("stale response");
    await rejected;
    expect(lost).toHaveBeenCalledTimes(1);
    await expect(ensureAnonymous()).resolves.toBe("anon-b");
    unsubscribe();
  });
});
