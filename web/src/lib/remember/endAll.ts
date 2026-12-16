// 9.10.2 D3 `all` and D6: "end every session" as prepare + execute with a request id kept in the tab's
// sessionStorage, one entry per target (scope) until a final answer, so closing and reopening a dialog resends the
// same id. Connection errors make the result unknown (resend the same id); request_* are final answers; a session
// refusal ends this login; success is shown only for a `done` result (G).
import { ApiError, call } from "../api";
import { randomB64 } from "./authSync";
import { isUnknownResult } from "./device";
import { classifyAllExecute, type AllOutcome } from "./reconcile";

const KEY = "epcReleaseAll:";
const LEGACY_KEY = "epcReleaseAll";

interface Stored {
  scope: string;
  requestId: string;
  prepared: boolean;
  unknown: boolean;
}

function read(scope: string): Stored | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY + scope) ?? "null") as Stored | null;
    return v && v.scope === scope ? v : null;
  } catch {
    return null;
  }
}
function writeScope(scope: string, v: Stored | null) {
  try {
    if (v) sessionStorage.setItem(KEY + scope, JSON.stringify(v));
    else sessionStorage.removeItem(KEY + scope);
  } catch {
    /* blocked storage */
  }
}

export const ownEndAllScope = (uid: string) => `own:${uid}`;
export const adminEndAllScope = (accountId: string, expectAuthUid: string) => `admin:${accountId}:${expectAuthUid}`;

/** A request id for this target is kept without a final answer: the next press resends it (G). */
export const unresolvedEndAll = (scope: string) => !!read(scope);

/** Logout: drop every kept request id of this tab (they belong to the ended session). */
export function clearAllEndAll() {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && (k.startsWith(KEY) || k === LEGACY_KEY)) keys.push(k);
    }
    for (const k of keys) sessionStorage.removeItem(k);
  } catch {
    /* blocked storage */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type EndAllResult = Exclude<AllOutcome, { kind: "refused" }> | { kind: "refused"; error: ApiError };

/**
 * Run prepare (resent on connection errors with the same id) then execute (resent while the result is unknown).
 * `scope` ties the stored id to this request target (own uid, or admin target account + uid); `fresh` starts a new
 * request (the user pressed again after a final answer). `onChecking` shows "처리 결과를 확인하는 중…".
 */
export async function runEndAll(o: {
  scope: string;
  fresh: boolean;
  own: boolean;
  prepare: (requestId: string) => Promise<unknown>;
  execute: (requestId: string) => Promise<{ state: string; endedAt?: number | null }>;
  onChecking: () => void;
  isRefusal: (e: unknown) => boolean;
}): Promise<EndAllResult> {
  const write = (v: Stored | null) => writeScope(o.scope, v);
  let st = o.fresh ? null : read(o.scope);
  if (!st) st = { scope: o.scope, requestId: randomB64(16), prepared: false, unknown: false };
  write(st);
  // prepare: resend on connection errors (harmless, same record)
  for (let i = 0; !st.prepared; i++) {
    try {
      await o.prepare(st.requestId);
      st = { ...st, prepared: true };
      write(st);
    } catch (e) {
      if (o.isRefusal(e)) return { kind: "refused", error: e as ApiError };
      if (e instanceof Error && !(e instanceof ApiError) && e.message === "cancelled") {
        write(null);
        throw e; // the re-auth dialog was cancelled
      }
      if (isUnknownResult(e) && i < 3) {
        await sleep(1500 * (i + 1));
        continue;
      }
      write(null);
      if (e instanceof ApiError && e.reason === "target_changed") return { kind: "target_changed" };
      if (e instanceof ApiError && e.reason === "reauth_required") throw e;
      return { kind: "failed" };
    }
  }
  for (let i = 0; i < 6; i++) {
    let out: AllOutcome;
    try {
      const a = await o.execute(st.requestId);
      out = classifyAllExecute({ ok: true, state: a.state, endedAt: a.endedAt ?? null }, st.unknown, o.own);
    } catch (e) {
      const reason = e instanceof ApiError ? e.reason : "unknown";
      const connection = isUnknownResult(e);
      out = classifyAllExecute({ ok: false, reason, connection, refusal: o.isRefusal(e) }, st.unknown, o.own);
      if (out.kind === "refused") {
        write(null);
        return { kind: "refused", error: e as ApiError };
      }
    }
    if (out.kind !== "unknown") {
      write(null);
      return out as Exclude<AllOutcome, { kind: "refused" }>;
    }
    st = { ...st, unknown: true };
    write(st);
    o.onChecking();
    await sleep(Math.min(2000 * (i + 1), 8000));
  }
  return { kind: "unknown" }; // still unknown: the id stays in this tab; pressing again resends it
}

/** D3 all for the own login. */
export function runOwnEndAll(uid: string, fresh: boolean, onChecking: () => void, isRefusal: (e: unknown) => boolean) {
  return runEndAll({
    scope: ownEndAllScope(uid),
    fresh,
    own: true,
    onChecking,
    isRefusal,
    prepare: (requestId) => call("releaseDevices", { all: true, prepare: true, requestId }),
    execute: (requestId) => call<{ state: string; endedAt?: number | null }>("releaseDevices", { all: true, requestId }),
  });
}

/** D6 for an account (admin): reason and the 5-minute re-auth are checked at prepare only. */
export function runAdminEndAll(o: { accountId: string; expectAuthUid: string; reason: string; fresh: boolean; onChecking: () => void; isRefusal: (e: unknown) => boolean; withReauth: <T>(fn: () => Promise<T>) => Promise<T> }) {
  return runEndAll({
    scope: adminEndAllScope(o.accountId, o.expectAuthUid),
    fresh: o.fresh,
    own: false,
    onChecking: o.onChecking,
    isRefusal: o.isRefusal,
    prepare: (requestId) => o.withReauth(() => call("adminReleaseDevices", { prepare: true, accountId: o.accountId, expectAuthUid: o.expectAuthUid, requestId, reason: o.reason })),
    execute: (requestId) => call<{ state: string; endedAt?: number | null }>("adminReleaseDevices", { accountId: o.accountId, expectAuthUid: o.expectAuthUid, requestId }),
  });
}
