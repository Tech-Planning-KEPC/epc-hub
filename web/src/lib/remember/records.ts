// 9.10.2 B: the device-side record (기기 쪽 기록) of "remember this device", one entry per deviceId in localStorage.
// State table (B): (none) -> pending -> active / undo_pending / release_pending -> (none). Every change below is a
// pure function over the record map so the rules are testable; the IO wrappers are at the bottom.
import { expiryOfLastDay } from "./dates";

export type RecordState = "pending" | "active" | "undo_pending" | "release_pending";
export type ReleaseCause = "user" | "cleanup" | "logout";

export interface DeviceRecord {
  uid: string;
  deviceId: string;
  /** Device secret (32 random bytes, base64url). Only its SHA-256 goes to the server at D1; D2 sends it. */
  secret: string;
  state: RecordState;
  /** auth_time (s) the server key is bound to (pending: the calling session's auth_time). */
  authTimeKey: number | null;
  /** Server expiry (ms) once known. */
  expiresAt: number | null;
  lastDay: string | null;
  requestKey: string | null;
  cause?: ReleaseCause;
  startedAuthTime?: number;
  startedSeq?: number;
  expectAuthTime?: number | null;
  undo?: true;
  /** Local bookkeeping: creation order (oldest release first) and D1 unknown-result count (D1 재시도 일정). */
  createdAt: number;
  unknown?: number;
  /** D3 moved: the one corrected resend was already used. */
  movedRetried?: true;
  /**
   * A D1 send of this pending is in flight (shared across tabs: the sender's random id and when it started). Other
   * tabs neither resend it nor turn it into undo_pending while it is fresh.
   */
  inflight?: { id: string; at: number };
}

/** A D1 send older than this is treated as finished (the callable gives up after 70 s). */
export const INFLIGHT_MS = 90_000;

export const isInflight = (r: DeviceRecord, nowMs: number) => !!r.inflight && nowMs - r.inflight.at < INFLIGHT_MS;

/**
 * Claim the D1 send of a pending record (under the lock). Returns null when the record is no longer pending or
 * another sender's claim is still fresh; otherwise the records with this sender's claim.
 */
export function claimInflight(records: Records, deviceId: string, id: string, nowMs: number): Records | null {
  const r = records[deviceId];
  if (!r || r.state !== "pending") return null;
  if (isInflight(r, nowMs) && r.inflight!.id !== id) return null;
  return { ...records, [deviceId]: { ...r, inflight: { id, at: nowMs } } };
}

/** Drop this sender's claim (other senders' claims stay). */
export function releaseInflight(records: Records, deviceId: string, id: string): Records {
  const r = records[deviceId];
  if (!r?.inflight || r.inflight.id !== id) return records;
  const { inflight: _i, ...rest } = r;
  return { ...records, [deviceId]: rest };
}

/**
 * A second unknown D1 result (same session): pending -> undo_pending, only when no other sender's send is in flight
 * (that send may still settle it).
 */
export function pendingToUndo(records: Records, deviceId: string, id: string, nowMs: number): Records {
  const r = records[deviceId];
  if (!r || r.state !== "pending") return records;
  if (isInflight(r, nowMs) && r.inflight!.id !== id) return records;
  const { inflight: _i, ...rest } = r;
  return { ...records, [deviceId]: { ...rest, state: "undo_pending" } };
}

export type Records = Record<string, DeviceRecord>;

export interface SessionCtx {
  uid: string;
  authTime: number;
  seq: number;
}

const HOLDING: RecordState[] = ["active", "pending", "undo_pending"];

/** Last moment the server key can live: the server expiry, else 00:00 PT after the last day (B). */
export function recordEnd(r: DeviceRecord): number | null {
  return r.expiresAt ?? (r.lastDay ? expiryOfLastDay(r.lastDay) : null);
}

export const isExpired = (r: DeviceRecord, nowMs: number) => {
  const end = recordEnd(r);
  return end != null && end <= nowMs;
};

const map = (records: Records, f: (r: DeviceRecord) => DeviceRecord | null): Records => {
  const out: Records = {};
  for (const r of Object.values(records)) {
    const n = f(r);
    if (n) out[n.deviceId] = n;
  }
  return out;
};

/** A record turned into a cleanup release: always carries the expected key (B). */
export function asCleanup(r: DeviceRecord, expect?: number | null): DeviceRecord {
  const { undo: _u, movedRetried: _m, inflight: _i, ...rest } = r;
  return { ...rest, state: "release_pending", cause: "cleanup", expectAuthTime: expect !== undefined ? expect : (r.expectAuthTime ?? r.authTimeKey) };
}

/** The uid's single active / pending / undo_pending record, if any. */
export function holdingRecord(records: Records, uid: string): DeviceRecord | null {
  return Object.values(records).find((r) => r.uid === uid && HOLDING.includes(r.state)) ?? null;
}

/** New pending record, saved BEFORE D1 is called (B). */
export function newPending(records: Records, r: Omit<DeviceRecord, "state" | "createdAt">, nowMs: number): Records {
  return { ...records, [r.deviceId]: { ...r, state: "pending", createdAt: nowMs, unknown: 0 } };
}

/**
 * Login screen submit succeeded (B ①⑤, done under the shared lock right before the new login is moved to the
 * shared auth): records of the new uid -> cleanup releases (expected key = their key); records of the uid of a
 * leftover logout pending -> release_pending(logout); other uids' holding records are dropped (their sessions are
 * gone from this browser), their release_pending stays for their next login unless past the last day.
 */
export function onLoginCommit(records: Records, newUid: string, pendingUid: string | null, nowMs: number): Records {
  return map(records, (r) => {
    if (r.state === "release_pending" && isExpired(r, nowMs)) return null;
    if (r.uid === newUid) {
      if (r.state === "release_pending" && r.cause === "cleanup" && !r.undo) return r;
      return asCleanup(r);
    }
    if (pendingUid && r.uid === pendingUid) {
      if (r.state === "release_pending") return r;
      return { ...r, state: "release_pending", cause: "logout", expectAuthTime: r.authTimeKey };
    }
    return HOLDING.includes(r.state) ? null : r;
  });
}

export interface LoadPlan {
  records: Records;
  /** pending of this session whose result is still unknown: send D1 again with the same arguments. */
  retryRegister: DeviceRecord | null;
  /** undo_pending of this session: send undo_register. */
  undo: DeviceRecord | null;
  /** active bound to an older auth_time of this uid: D2 candidate (the caller checks the lock and persistence). */
  rebind: DeviceRecord | null;
  /** release_pending of this uid, oldest first, at most 10 (D3 items). */
  release: DeviceRecord[];
}

/** Session load (세션 로드마다): expire, convert stale items, and pick what to send. */
export function planSessionLoad(records: Records, ctx: SessionCtx, nowMs: number): LoadPlan {
  let retryRegister: DeviceRecord | null = null;
  let undo: DeviceRecord | null = null;
  let rebind: DeviceRecord | null = null;
  const next = map(records, (r) => {
    if (r.state === "release_pending" && isExpired(r, nowMs)) return null;
    if (r.uid !== ctx.uid) return r;
    const sameSession = r.authTimeKey === ctx.authTime;
    switch (r.state) {
      case "pending":
        if (sameSession) {
          if (!isInflight(r, nowMs)) retryRegister = r; // a send in flight (any tab) is left to settle
          return r;
        }
        return asCleanup(r);
      case "undo_pending":
        if (sameSession) return (undo = r);
        return asCleanup(r);
      case "active":
        if (r.authTimeKey != null && r.authTimeKey < ctx.authTime) rebind = r;
        return r;
      case "release_pending":
        if (r.undo) {
          if (sameSession) return r;
          return asCleanup(r);
        }
        if ((r.cause === "user" || r.cause === "logout") && (r.startedAuthTime !== ctx.authTime || r.startedSeq !== ctx.seq)) return asCleanup(r);
        return r;
    }
  });
  const undoItem = Object.values(next).find((r) => r.uid === ctx.uid && r.state === "release_pending" && r.undo && r.authTimeKey === ctx.authTime);
  const release = Object.values(next)
    .filter((r) => r.uid === ctx.uid && r.state === "release_pending" && !r.undo)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, 10);
  return { records: next, retryRegister, undo: undo ?? undoItem ?? null, rebind, release };
}

/** D3 item body for a record: cleanup and logout send the expected key, a user release (same session) does not. */
export function releaseItemOf(r: DeviceRecord): { deviceId: string; expectAuthTime?: number } {
  if (r.cause === "user") return { deviceId: r.deviceId };
  return r.expectAuthTime != null ? { deviceId: r.deviceId, expectAuthTime: r.expectAuthTime } : { deviceId: r.deviceId };
}

export type ItemResult = { deviceId: string; result: "ended" | "already_ended" | "not_mine" | "moved" | "cancel_marked"; authTimeKey?: number };

export interface ReleaseCtx extends SessionCtx {
  /** This login chose to remember (device-stored login, not an admin): a moved key equal to ours may go back to active. */
  rememberChosen: boolean;
}

export interface ReleaseOutcome {
  records: Records;
  /** A user release of THIS device, answered inside the session that started it: log out (G). */
  logoutUser: boolean;
  /** Corrected resends (moved to an older key of this browser). */
  resend: DeviceRecord[];
  /** Items to clear with undo_register instead (moved to our own key, no restore possible). */
  undo: DeviceRecord[];
}

/** D3 items answer (G rows "D3 항목"): drop confirmed items, handle moved; nothing else changes. */
export function applyReleaseResults(records: Records, results: ItemResult[], ctx: ReleaseCtx): ReleaseOutcome {
  const next: Records = { ...records };
  let logoutUser = false;
  const resend: DeviceRecord[] = [];
  const undo: DeviceRecord[] = [];
  for (const res of results) {
    const r = next[res.deviceId];
    if (!r || r.state !== "release_pending") continue;
    if (res.result !== "moved") {
      delete next[res.deviceId];
      // G: this device's user release answered in the session that started it logs out, whatever key the device
      // was bound to (after a re-auth whose D2 failed it is still the older key, and the session must still end).
      if (r.cause === "user" && r.startedAuthTime === ctx.authTime && r.startedSeq === ctx.seq) logoutUser = true;
      continue;
    }
    const k = res.authTimeKey;
    if (k == null) continue;
    if (k !== ctx.authTime) {
      if (r.movedRetried) continue; // one corrected resend only; the item waits for the next session load
      const fixed: DeviceRecord = { ...r, expectAuthTime: k, movedRetried: true };
      next[r.deviceId] = fixed;
      resend.push(fixed);
      continue;
    }
    const others = Object.values(next).some((o) => o.deviceId !== r.deviceId && o.uid === r.uid && HOLDING.includes(o.state));
    if (ctx.rememberChosen && !others) {
      const { cause: _c, startedAuthTime: _a, startedSeq: _s, expectAuthTime: _e, movedRetried: _m, undo: _u, ...rest } = r;
      next[r.deviceId] = { ...rest, state: "active", authTimeKey: k };
    } else {
      const marked: DeviceRecord = { ...r, undo: true, authTimeKey: k };
      next[r.deviceId] = marked;
      undo.push(marked);
    }
  }
  return { records: next, logoutUser, resend, undo };
}

export type UndoResult = "ok" | "device_ended" | "remember_conflict";

/** undo_register answer (D3, from undo_pending or an undo-marked release). */
export function applyUndoResult(records: Records, deviceId: string, result: UndoResult, authTimeKey?: number): Records {
  const r = records[deviceId];
  if (!r) return records;
  const next = { ...records };
  if (result === "ok" || result === "device_ended") delete next[deviceId];
  else next[deviceId] = asCleanup(r, authTimeKey ?? r.authTimeKey);
  return next;
}

/**
 * D4 [로그아웃] pressed (lock held, epcStaffAuth = this tab's login): every record of the uid, any state, becomes
 * release_pending(logout) started by this session, with the expected key at the start (pending: our auth_time).
 */
export function onLogoutPress(records: Records, ctx: SessionCtx): Records {
  return map(records, (r) => {
    if (r.uid !== ctx.uid) return r;
    const expect = r.state === "pending" ? ctx.authTime : r.state === "release_pending" ? (r.expectAuthTime ?? r.authTimeKey ?? ctx.authTime) : (r.authTimeKey ?? ctx.authTime);
    const { undo: _u, movedRetried: _m, inflight: _i, ...rest } = r;
    return { ...rest, state: "release_pending", cause: "logout", startedAuthTime: ctx.authTime, startedSeq: ctx.seq, expectAuthTime: expect };
  });
}

/** D4 results: confirmed items go; moved to a key <= the logging-out session's -> resend once, newer -> drop. */
export function applyLogoutResults(records: Records, results: ItemResult[], logoutAuthTime: number): { records: Records; resend: DeviceRecord[] } {
  const next: Records = { ...records };
  const resend: DeviceRecord[] = [];
  for (const res of results) {
    const r = next[res.deviceId];
    if (!r) continue;
    if (res.result !== "moved") {
      delete next[res.deviceId];
      continue;
    }
    const k = res.authTimeKey;
    if (k == null) continue;
    if (k > logoutAuthTime) delete next[res.deviceId];
    else if (!r.movedRetried) {
      const fixed: DeviceRecord = { ...r, expectAuthTime: k, movedRetried: true };
      next[r.deviceId] = fixed;
      resend.push(fixed);
    }
  }
  return { records: next, resend };
}

/** E refusal logout (B ③): holding records of the uid go; release_pending only for login_not_active. */
export function onRefusal(records: Records, uid: string, reason: string): Records {
  return map(records, (r) => {
    if (r.uid !== uid) return r;
    if (r.state === "release_pending") return reason === "login_not_active" ? null : r;
    return null;
  });
}

/** E logout pending finish (B ④): the uid's records become release_pending(logout) with the key at finish time. */
export function onPendingFinish(records: Records, uid: string, ctx: { authTime: number | null; seq: number | null }): Records {
  return map(records, (r) => {
    if (r.uid !== uid) return r;
    if (r.state === "release_pending" && r.cause === "cleanup") return r;
    const expect = r.state === "pending" ? (ctx.authTime ?? r.authTimeKey) : (r.expectAuthTime ?? r.authTimeKey);
    const { undo: _u, movedRetried: _m, inflight: _i, ...rest } = r;
    return {
      ...rest,
      state: "release_pending",
      cause: "logout",
      expectAuthTime: expect,
      ...(ctx.authTime != null && ctx.seq != null ? { startedAuthTime: ctx.authTime, startedSeq: ctx.seq } : {}),
    };
  });
}

/** D7 done: the old uid is retired, its records simply go (B ②). */
export function dropUid(records: Records, uid: string): Records {
  return map(records, (r) => (r.uid === uid ? null : r));
}

// ---------- IO ----------

export const RECORDS_KEY = "epcRememberDevices";

export function readRecords(): Records {
  try {
    const v = JSON.parse(localStorage.getItem(RECORDS_KEY) ?? "{}") as Records;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function writeRecords(r: Records) {
  try {
    if (Object.keys(r).length) localStorage.setItem(RECORDS_KEY, JSON.stringify(r));
    else localStorage.removeItem(RECORDS_KEY);
  } catch {
    /* storage full / blocked: nothing more to do */
  }
}

export function updateRecords(f: (r: Records) => Records): Records {
  const next = f(readRecords());
  writeRecords(next);
  return next;
}
