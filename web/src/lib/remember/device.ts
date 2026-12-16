// 9.10.2 D1-D4 on the screen side: register (D1), rebind after re-auth (D2), release items / undo (D3), the logout
// release (D4) and the per-session-load work. Record rules are in records.ts, texts in messages.ts.
import { ApiError, call } from "../api";
import {
  hasLocks, LockTimeout, randomB64, readAuthRecord, readMySeq, sha256Hex, signOutRecorded, withAuthLock,
} from "./authSync";
import { registerFailText, rebindFailText, deviceReleasedText, REFUSAL_CODES, RM } from "./messages";
import { setRememberNotice } from "./notices";
import {
  applyLogoutResults, applyReleaseResults, applyUndoResult, asCleanup, newPending, onLogoutPress, planSessionLoad,
  readRecords, releaseItemOf, updateRecords, writeRecords, type DeviceRecord, type ItemResult, type Records,
} from "./records";
import type { Persistence } from "./reconcile";

export type RememberSwitch = "off" | "on" | "paused";

/** The calling session (E: every request remembers (uid, auth_time, seq) when it starts). */
export interface RememberCtx {
  uid: string;
  authTime: number;
  seq: number;
  persistence: Persistence;
  isAdmin: boolean;
  sw: RememberSwitch;
}

/** Hooks the session provider installs: refusal logout, sessionUntil updates, logout with a notice. */
export const rememberHooks = {
  onRefusal: (_e: ApiError, _ctx: RememberCtx, _source?: "register"): void => undefined,
  onSessionUntil: (_ms: number | null, _ctx: RememberCtx): void => undefined,
  onLoggedOut: (_notice: string | null): void => undefined,
};

/** Connection error / timeout / no answer: the result is unknown (not a failure). */
export function isUnknownResult(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true;
  if (["functions/unavailable", "functions/deadline-exceeded", "unavailable", "deadline-exceeded"].includes(e.code)) return true;
  return (e.code === "functions/internal" || e.code === "internal") && (e.reason === e.code || !e.reason);
}

const sessionUntilOf = (e: unknown): number | null | undefined => (e instanceof ApiError ? (e.details?.sessionUntil as number | null | undefined) : undefined);

/** Still the same session as when the work started (uid, auth_time, seq)? */
function stillCurrent(ctx: RememberCtx): boolean {
  const rec = readAuthRecord();
  return !!rec && rec.uid === ctx.uid && rec.authTime === ctx.authTime && rec.seq === ctx.seq && readMySeq() === ctx.seq;
}

/**
 * While a flow that ends this very session runs ([해제] of this device, [모든 기기에서 로그아웃]), the signal's
 * refusal is left to that flow so the G notice of the flow is the one shown.
 */
export const refusalGate = { until: 0 };
export const refusalGated = () => Date.now() < refusalGate.until;

/** D1 calls in flight in this tab (the session load must not resend them). */
const inflight = new Set<string>();

function handleRefusal(e: unknown, ctx: RememberCtx, source?: "register"): boolean {
  if (e instanceof ApiError && REFUSAL_CODES.has(e.reason)) {
    rememberHooks.onRefusal(e, ctx, source);
    return true;
  }
  return false;
}

function reportUntil(e: unknown, ctx: RememberCtx) {
  const u = sessionUntilOf(e);
  if (u !== undefined && stillCurrent(ctx)) rememberHooks.onSessionUntil(u, ctx);
}

/** "iPhone · Safari" style device label (B: no full user agent, no IP). */
export function deviceLabel(ua: string = navigator.userAgent): string {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "기기";
  const br = /KAKAOTALK/i.test(ua) ? "카카오톡" : /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "삼성 인터넷"
    : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "브라우저";
  return `${os} · ${br}`;
}

/** Can this login register (A, F): switch on, Web Locks, a device-stored login, not an admin. */
export const canRemember = (ctx: Pick<RememberCtx, "sw" | "persistence" | "isAdmin">) => ctx.sw === "on" && hasLocks() && ctx.persistence === "local" && !ctx.isAdmin;

// ---------- the chosen last day of this tab (for [다시 시도]) ----------

const LASTDAY_KEY = "epcRememberLastDay";
export const rememberLastDay = (uid: string, day: string) => sessionStorage.setItem(LASTDAY_KEY, JSON.stringify({ uid, day }));
export function chosenLastDay(uid: string): string | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(LASTDAY_KEY) ?? "null") as { uid: string; day: string } | null;
    return v?.uid === uid ? v.day : null;
  } catch {
    return null;
  }
}

// ---------- D1 ----------

interface RememberAnswer {
  expiresAt: number;
  authTimeKey: number;
  sessionUntil: number | null;
}

async function sendRegister(r: DeviceRecord): Promise<RememberAnswer> {
  return call<RememberAnswer>("rememberDevice", {
    deviceId: r.deviceId,
    secretHash: await sha256Hex(r.secret),
    requestKey: r.requestKey,
    lastDay: r.lastDay,
    label: deviceLabel(),
  });
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

type RegisterResult = "active" | "failed" | "unknown" | "refused" | "stale";

/** Apply one D1 answer to the record (G rows D1). */
function settleRegister(ctx: RememberCtx, r: DeviceRecord, res: { ok: RememberAnswer } | { err: unknown }): RegisterResult {
  if ("ok" in res) {
    updateRecords((all) => {
      const cur = all[r.deviceId];
      if (!cur || cur.state !== "pending") return all;
      return { ...all, [r.deviceId]: { ...cur, state: "active", expiresAt: res.ok.expiresAt, authTimeKey: res.ok.authTimeKey, unknown: 0 } };
    });
    if (stillCurrent(ctx)) rememberHooks.onSessionUntil(res.ok.sessionUntil, ctx);
    setRememberNotice(null);
    return "active";
  }
  const e = res.err;
  if (isUnknownResult(e)) return "unknown";
  updateRecords((all) => {
    const next = { ...all };
    if (next[r.deviceId]?.state === "pending") delete next[r.deviceId];
    return next;
  });
  if (handleRefusal(e, ctx, "register")) return "refused";
  reportUntil(e, ctx);
  const reason = e instanceof ApiError ? e.reason : "unknown";
  const t = registerFailText(reason, sessionUntilOf(e));
  if (stillCurrent(ctx)) setRememberNotice({ text: t.text, retry: t.retry });
  return "failed";
}

/**
 * D1 right after a login (background, the first screen does not wait): save `pending` first, send, one resend
 * after 3 s on an unknown result; still unknown -> keep pending with "기억 확인 중" (next session load sends again).
 */
export async function registerDevice(ctx: RememberCtx, lastDay: string): Promise<RegisterResult> {
  if (!canRemember(ctx)) return "failed";
  rememberLastDay(ctx.uid, lastDay);
  const rec: Omit<DeviceRecord, "state" | "createdAt"> = {
    uid: ctx.uid,
    deviceId: randomB64(16),
    secret: randomB64(32),
    authTimeKey: ctx.authTime,
    expiresAt: null,
    lastDay,
    requestKey: randomB64(16),
  };
  const saved = await withAuthLock(() => {
    if (!stillCurrent(ctx)) return false;
    const all = readRecords();
    if (Object.values(all).some((x) => x.uid === ctx.uid && (x.state === "active" || x.state === "pending" || x.state === "undo_pending"))) return false;
    writeRecords(newPending(all, rec, Date.now()));
    return true;
  });
  if (!saved) return "stale";
  const r = readRecords()[rec.deviceId];
  inflight.add(r.deviceId);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(3000);
      let out: RegisterResult;
      try {
        out = settleRegister(ctx, r, { ok: await sendRegister(r) });
      } catch (e) {
        out = settleRegister(ctx, r, { err: e });
      }
      if (out !== "unknown") return out;
      if (stillCurrent(ctx)) setRememberNotice({ text: RM.checking, checking: true });
    }
    updateRecords((all) => (all[r.deviceId] ? { ...all, [r.deviceId]: { ...all[r.deviceId], unknown: 2 } } : all));
    return "unknown";
  } finally {
    inflight.delete(r.deviceId);
  }
}

/** Session load: a pending of this session gets one more send; still unknown -> undo_pending. */
async function retryRegister(ctx: RememberCtx, r: DeviceRecord) {
  if (inflight.has(r.deviceId)) return;
  setRememberNotice({ text: RM.checking, checking: true });
  let out: RegisterResult;
  try {
    out = settleRegister(ctx, r, { ok: await sendRegister(r) });
  } catch (e) {
    out = settleRegister(ctx, r, { err: e });
  }
  if (out === "unknown") {
    await withAuthLock(() => {
      if (!stillCurrent(ctx)) return;
      updateRecords((all) => (all[r.deviceId]?.state === "pending" ? { ...all, [r.deviceId]: { ...all[r.deviceId], state: "undo_pending" } } : all));
    });
  }
}

// ---------- D3 undo_register ----------

async function sendUndo(ctx: RememberCtx, r: DeviceRecord) {
  if (r.state === "undo_pending") setRememberNotice({ text: RM.checking, checking: true });
  try {
    const a = await call<{ result: "ok" | "device_ended" | "remember_conflict"; authTimeKey?: number; sessionUntil: number | null }>("releaseDevices", {
      items: [{ deviceId: r.deviceId }],
      reason: "undo_register",
    });
    updateRecords((all) => applyUndoResult(all, r.deviceId, a.result, a.authTimeKey));
    if (stillCurrent(ctx)) rememberHooks.onSessionUntil(a.sessionUntil, ctx);
    if (a.result === "ok") setRememberNotice({ text: registerFailText("undo", a.sessionUntil).text, retry: true });
    else if (a.result === "device_ended") setRememberNotice({ text: deviceReleasedText });
    else {
      setRememberNotice({ text: registerFailText("undo", a.sessionUntil).text, retry: true });
      const cur = readRecords()[r.deviceId];
      if (cur) await sendReleases(ctx, [cur]);
    }
  } catch (e) {
    if (handleRefusal(e, ctx)) return;
    reportUntil(e, ctx); // unknown: keep, next session load sends again
  }
}

// ---------- D3 items ----------

export interface ReleaseRun {
  /** The user release of this device, answered in its own session: the caller logs out (G). */
  logoutUser: boolean;
  /** Some items stayed (connection error / failure). */
  unconfirmed: boolean;
}

/** Send release_pending items (10 per call, one after another), apply results, one corrected resend for moved. */
export async function sendReleases(ctx: RememberCtx, items: DeviceRecord[], deadlineMs?: number): Promise<ReleaseRun> {
  let logoutUser = false;
  let unconfirmed = false;
  let queue = [...items];
  let rounds = 0;
  while (queue.length && rounds < 4) {
    rounds++;
    const batch = queue.slice(0, 10);
    queue = queue.slice(10);
    if (deadlineMs && Date.now() >= deadlineMs) {
      unconfirmed = true;
      break;
    }
    try {
      const a = await call<{ results: ItemResult[]; sessionUntil: number | null }>("releaseDevices", { items: batch.map(releaseItemOf), reason: "released" });
      const out = applyReleaseResults(readRecords(), a.results, {
        uid: ctx.uid,
        authTime: ctx.authTime,
        seq: ctx.seq,
        rememberChosen: ctx.persistence === "local" && !ctx.isAdmin,
      });
      writeRecords(out.records);
      if (stillCurrent(ctx)) rememberHooks.onSessionUntil(a.sessionUntil, ctx);
      logoutUser ||= out.logoutUser;
      queue.push(...out.resend);
      for (const u of out.undo) await sendUndo(ctx, u);
    } catch (e) {
      unconfirmed = true;
      if (handleRefusal(e, ctx)) return { logoutUser: false, unconfirmed };
      reportUntil(e, ctx);
      if (isUnknownResult(e)) break; // keep the rest for the next session load
    }
  }
  return { logoutUser, unconfirmed: unconfirmed || queue.length > 0 };
}

// ---------- D2 ----------

/**
 * D2 after a re-auth (same uid, new auth_time), under the lock: the record must still be active, epcStaffAuth must
 * point at this token, and the record key must be older. At most 5 s in the lock; longer = connection error.
 */
export async function rebindAfterReauth(ctx: RememberCtx, depth = 0): Promise<void> {
  if (!hasLocks() || ctx.persistence !== "local" || ctx.sw === "off") return;
  let staleKey: number | null = null;
  let cleanup: DeviceRecord | null = null;
  try {
    await withAuthLock(async () => {
      const rec = readAuthRecord();
      if (!rec || rec.uid !== ctx.uid || rec.authTime !== ctx.authTime) return;
      const r = Object.values(readRecords()).find((x) => x.uid === ctx.uid && x.state === "active");
      if (!r || r.authTimeKey == null || r.authTimeKey >= ctx.authTime) return;
      let answer: RememberAnswer;
      try {
        answer = await Promise.race([
          call<RememberAnswer>("rebindDevice", { deviceId: r.deviceId, secret: r.secret, fromAuthTime: r.authTimeKey }),
          sleep(5000).then(() => {
            throw new ApiError("functions/deadline-exceeded", "functions/deadline-exceeded", "timeout");
          }),
        ]);
      } catch (e) {
        if (isUnknownResult(e)) return; // stays active, next session load sends the same arguments
        const reason = e instanceof ApiError ? e.reason : "";
        if (REFUSAL_CODES.has(reason)) {
          handleRefusal(e, ctx);
          return;
        }
        reportUntil(e, ctx);
        if (reason === "rebind_stale") {
          const k = (e as ApiError).details?.authTimeKey as number | undefined;
          if (k != null && k < ctx.authTime && depth === 0) {
            updateRecords((all) => ({ ...all, [r.deviceId]: { ...r, authTimeKey: k } }));
            staleKey = k;
          }
          return; // k >= auth_time: this tab's login is late; the reconcile path re-reads the generation
        }
        if (reason === "device_ended" || reason === "device_mismatch") {
          updateRecords((all) => {
            const n = { ...all };
            delete n[r.deviceId];
            return n;
          });
          setRememberNotice({ text: rebindFailText(reason, sessionUntilOf(e)) });
          return;
        }
        // reauth_required, remember_conflict, remember_disabled: cleanup release of the old key (no logout)
        const c = asCleanup(r, r.authTimeKey);
        updateRecords((all) => ({ ...all, [r.deviceId]: c }));
        cleanup = c;
        setRememberNotice({ text: rebindFailText(reason, sessionUntilOf(e)) });
        return;
      }
      updateRecords((all) => ({ ...all, [r.deviceId]: { ...r, authTimeKey: answer.authTimeKey, expiresAt: answer.expiresAt } }));
      rememberHooks.onSessionUntil(answer.sessionUntil, ctx);
    });
  } catch (e) {
    if (!(e instanceof LockTimeout)) throw e;
  }
  if (staleKey != null) return rebindAfterReauth(ctx, depth + 1);
  if (cleanup) await sendReleases(ctx, [cleanup]);
}

// ---------- session load ----------

/**
 * Every session load (after getMyAccount allowed this session): under the lock, only when epcStaffAuth is this
 * tab's login, plan the work; then send outside the lock.
 */
export async function runSessionLoad(ctx: RememberCtx): Promise<void> {
  if (ctx.sw === "off") return;
  const plan = await withAuthLock(() => {
    if (!stillCurrent(ctx)) return null;
    const p = planSessionLoad(readRecords(), ctx, Date.now());
    writeRecords(p.records);
    return p;
  }).catch(() => null);
  if (!plan) return;
  if (plan.retryRegister) await retryRegister(ctx, plan.retryRegister);
  if (plan.undo) await sendUndo(ctx, plan.undo);
  if (plan.rebind) await rebindAfterReauth(ctx);
  if (plan.release.length) await sendReleases(ctx, plan.release);
}

// ---------- the card's [해제] ----------

/**
 * [해제] on a row. This device: release_pending(user) started by this session (logout when answered in it).
 * Another device: a plain release without an expected key (no record here).
 */
export async function releaseFromCard(ctx: RememberCtx, deviceId: string): Promise<"logout" | "ended" | "checking"> {
  const local = readRecords()[deviceId];
  if (local && local.uid === ctx.uid) {
    refusalGate.until = Date.now() + 30_000;
    try {
      return await releaseOwn(ctx, deviceId);
    } finally {
      refusalGate.until = 0;
    }
  }
  const a = await call<{ results: ItemResult[]; sessionUntil: number | null }>("releaseDevices", { items: [{ deviceId }], reason: "released" });
  rememberHooks.onSessionUntil(a.sessionUntil, ctx);
  return "ended";
}

async function releaseOwn(ctx: RememberCtx, deviceId: string): Promise<"logout" | "ended" | "checking"> {
  const moved = await withAuthLock(() => {
    if (!stillCurrent(ctx)) return null;
    const cur = readRecords()[deviceId];
    if (!cur) return null;
    const { undo: _u, movedRetried: _m, ...rest } = cur;
    const r: DeviceRecord = { ...rest, state: "release_pending", cause: "user", startedAuthTime: ctx.authTime, startedSeq: ctx.seq, expectAuthTime: null };
    updateRecords((all) => ({ ...all, [deviceId]: r }));
    return r;
  });
  if (!moved) return "checking";
  const out = await sendReleases(ctx, [moved]);
  if (out.logoutUser) {
    await logoutNow(ctx, RM.releasedThisDevice);
    return "logout";
  }
  if (out.unconfirmed) {
    setRememberNotice({ text: RM.releaseChecking, checking: true });
    return "checking";
  }
  return "ended";
}

/** Log out right away under the lock when the record is still this session (G "잠금 안에서 로그아웃"). */
async function logoutNow(ctx: RememberCtx, notice: string | null) {
  await withAuthLock(async () => {
    const rec = readAuthRecord();
    if (!rec || rec.uid !== ctx.uid || rec.authTime !== ctx.authTime) return;
    await signOutRecorded();
  });
  rememberHooks.onLoggedOut(notice);
}

export { logoutNow as logoutWithNotice };

// ---------- D4 ----------

export type LogoutResult = "done" | "unconfirmed" | "pending" | "stale";

/**
 * D4 [로그아웃], 3 s in total from the press. Lock -> check the generation -> every record of the uid becomes
 * release_pending(logout) with the expected key -> releaseDevices(reason logout), 10 at a time -> signOut.
 * No lock within 3 s: return "pending" (the caller writes epcLogoutPending, no signOut).
 */
export async function logoutD4(given: RememberCtx | null, pressedAt: number = Date.now()): Promise<LogoutResult> {
  const deadline = pressedAt + 3000;
  try {
    return await withAuthLock(async () => {
      const rec = readAuthRecord();
      if (!given || !rec?.uid) {
        await signOutRecorded();
        return "done";
      }
      // Another tab logged in anew (another uid): never sign that login out from here.
      if (rec.uid !== given.uid || rec.authTime == null) return "stale";
      // Same uid re-authenticated in another tab: log out that current session of the same lineage.
      const ctx: RememberCtx = rec.authTime !== given.authTime ? { ...given, authTime: rec.authTime, seq: rec.seq } : given;
      let records: Records = onLogoutPress(readRecords(), ctx);
      writeRecords(records);
      let mine = Object.values(records).filter((r) => r.uid === ctx.uid && r.state === "release_pending" && !(r.expiresAt != null && r.expiresAt <= Date.now()));
      let unconfirmed = false;
      if (mine.length && ctx.sw !== "off") {
        let rounds = 0;
        while (mine.length && rounds < 4 && Date.now() < deadline) {
          rounds++;
          const batch = mine.slice(0, 10);
          mine = mine.slice(10);
          try {
            const left = deadline - Date.now();
            const a = await Promise.race([
              call<{ results: ItemResult[] }>("releaseDevices", { items: batch.map((r) => ({ deviceId: r.deviceId, expectAuthTime: r.expectAuthTime ?? undefined })), reason: "logout" }),
              sleep(left).then(() => null),
            ]);
            if (!a) {
              unconfirmed = true;
              break;
            }
            const out = applyLogoutResults(readRecords(), a.results, ctx.authTime);
            writeRecords(out.records);
            records = out.records;
            mine.push(...out.resend);
          } catch {
            unconfirmed = true;
            break;
          }
        }
        if (mine.length) unconfirmed = true;
      } else if (mine.length) unconfirmed = true;
      await signOutRecorded();
      return unconfirmed ? "unconfirmed" : "done";
    }, Math.max(0, deadline - Date.now()));
  } catch (e) {
    if (e instanceof LockTimeout) return "pending";
    throw e;
  }
}

/**
 * Logout pending finish by the tab holding the lineage's current login (E): release with the current token for up
 * to 3 s (already under the caller's lock), then signOut. Returns whether something stayed unconfirmed.
 */
export async function finishPendingRelease(ctx: RememberCtx): Promise<boolean> {
  const deadline = Date.now() + 3000;
  let mine = Object.values(readRecords()).filter((r) => r.uid === ctx.uid && r.state === "release_pending");
  let unconfirmed = false;
  if (mine.length && ctx.sw !== "off") {
    try {
      while (mine.length && Date.now() < deadline) {
        const batch = mine.slice(0, 10);
        mine = mine.slice(10);
        const a = await Promise.race([
          call<{ results: ItemResult[] }>("releaseDevices", { items: batch.map((r) => ({ deviceId: r.deviceId, expectAuthTime: r.expectAuthTime ?? undefined })), reason: "logout" }),
          sleep(Math.max(0, deadline - Date.now())).then(() => null),
        ]);
        if (!a) {
          unconfirmed = true;
          break;
        }
        const out = applyLogoutResults(readRecords(), a.results, ctx.authTime);
        writeRecords(out.records);
        mine.push(...out.resend.filter((r) => !batch.some((b) => b.deviceId === r.deviceId && b.movedRetried)));
      }
    } catch {
      unconfirmed = true;
    }
    if (mine.length) unconfirmed = true;
  } else if (mine.length) unconfirmed = true;
  await signOutRecorded();
  return unconfirmed;
}
