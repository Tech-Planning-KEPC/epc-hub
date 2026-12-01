// Anonymous claimant session (design.md 10.3). A staff login in the same browser is not a claimant session.
// Also the first-screen preparation (design.md 8.1 첫 화면 표시): anonymous sign-in + createDraft, tracked as
// preparing / slow (5 s) / stalled (20 s) / error, with a retry that reuses the in-flight request.
import { signInAnonymously } from "firebase/auth";
import { auth } from "../../../lib/firebase";

export class StaffSessionError extends Error {}

export async function ensureAnonymous(): Promise<string> {
  await auth.authStateReady();
  const u = auth.currentUser;
  if (u?.isAnonymous) return u.uid;
  if (u && !u.isAnonymous) throw new StaffSessionError("staff_session");
  const cred = await signInAnonymously(auth);
  return cred.user.uid;
}

// ---------- first-screen preparation ----------

export const PREP_SLOW_MS = 5_000;
export const PREP_STALL_MS = 20_000;

/** preparing → slow (5 s) → stalled (20 s); error on failure; staff when a staff login is active; ready with a draft. */
export type PrepPhase = "preparing" | "slow" | "stalled" | "error" | "staff" | "ready";

export interface PrepState {
  phase: PrepPhase;
  draftId: string | null;
}

/** The prepare-request id the screen makes once when it opens (createDraft returns the same draft for it). */
export function newPrepareRequestId(): string {
  const bytes = new Uint8Array(15);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `p_${b64}`;
}

interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (h: unknown) => void;
}

const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface DraftPreparer {
  /** Start preparing, or (when a request is still in flight) keep waiting for it. Also the [다시 시도] action. */
  start(): void;
  /** Stop reporting (screen closed). A late result is ignored. */
  dispose(): void;
}

/**
 * `prepare(requestId)` signs in anonymously and calls createDraft with the request id, resolving to the draft id.
 * Retrying while a request is in flight never sends a second one; after a failure the new attempt uses the same
 * request id, so the server hands back the same draft if the earlier attempt did create one.
 */
export function createDraftPreparer(opts: {
  requestId: string;
  prepare: (requestId: string) => Promise<string>;
  onState: (s: PrepState) => void;
  slowMs?: number;
  stallMs?: number;
  timers?: Timers;
}): DraftPreparer {
  const timers = opts.timers ?? defaultTimers;
  const slowMs = opts.slowMs ?? PREP_SLOW_MS;
  const stallMs = opts.stallMs ?? PREP_STALL_MS;
  let inFlight = false;
  let finished = false;
  let disposed = false;
  let attempt = 0;
  let handles: unknown[] = [];

  const emit = (phase: PrepPhase, draftId: string | null = null) => {
    if (!disposed) opts.onState({ phase, draftId });
  };
  const clearTimers = () => {
    handles.forEach((h) => timers.clear(h));
    handles = [];
  };
  const armTimers = () => {
    clearTimers();
    handles = [
      timers.set(() => inFlight && !finished && emit("slow"), slowMs),
      timers.set(() => inFlight && !finished && emit("stalled"), stallMs),
    ];
  };

  return {
    start() {
      if (finished || disposed) return;
      emit("preparing");
      armTimers();
      if (inFlight) return; // keep waiting for the request already sent
      inFlight = true;
      const mine = ++attempt;
      opts.prepare(opts.requestId).then(
        (draftId) => {
          if (mine !== attempt) return;
          inFlight = false;
          finished = true;
          clearTimers();
          emit("ready", draftId);
        },
        (e) => {
          if (mine !== attempt) return;
          inFlight = false;
          clearTimers();
          emit(e instanceof StaffSessionError ? "staff" : "error");
        },
      );
    },
    dispose() {
      disposed = true;
      clearTimers();
    },
  };
}
