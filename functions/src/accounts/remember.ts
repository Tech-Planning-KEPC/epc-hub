// 9.10.2 로그인 기기 기억 (1.26, Q74): shared pieces used by the callables (rememberFns.ts), the retire transactions
// (9.11 / 9.12), the 9.11 credential ops and nightlySweep.
//
//   authAccounts/{uid}.rememberUntil   { [auth_time as string]: expiry | end mark }   (judged by C, lib/session.ts)
//   authAccounts/{uid}.sessionsEndedAt commit time of the last "end every session" transaction (C 1)
//   authAccounts/{uid}/devices/{id}    { secretHash, requestKey, label, lastDay, createdAt, expiresAt, authTimeKey,
//                                        endedAt, endReason }   functions only (rules deny everything)
//   authAccounts/{uid}/endRequests/{requestId}  D3 all / D6 request records (prepare -> execute, 10 minutes)
//   users/{accountId}.sessionsChangedAt signal written by every write that ends a session (E)
//   settings/features.rememberDevice   off (default) | on | paused; rememberDeviceOpenedAt => off acts as paused
import { FieldPath, type DocumentReference, type QueryDocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { writeAudit } from "../lib/audit";
import { addDays, pacificDate, pacificMidnightMs } from "../shared/time";
import type { RetiredFor } from "../shared/types";
import { authAccountRef, userRef } from "./model";

export const REMEMBER = {
  /** B: active devices per login account; the 11th replaces the oldest. */
  maxActiveDevices: 10,
  /** C 만료 상한: expiry <= auth_time + 366 days. */
  maxDays: 366,
  /** A: last day = tomorrow .. today + 365 (church date of the login). */
  maxLastDayOffset: 365,
  /** D1/D2: sign-in within 5 minutes (entry and commit). */
  recentAuthSeconds: 300,
  /** D3 items per call. */
  maxItems: 10,
  /** D3 all / D6: execution allowed until issuedAt + 10 minutes. */
  endRequestMinutes: 10,
  /** F: request records and ended device docs are deleted 30 days later. */
  endRequestKeepDays: 30,
  endedDeviceKeepDays: 30,
  /** B: label cut by the server. */
  labelMax: 40,
} as const;

export type EndReason =
  | "released"
  | "released_all"
  | "admin_released"
  | "expired"
  | "password_changed"
  | "account_ended"
  | "replaced"
  | "logout"
  | "register_cancelled";

export interface DeviceDoc {
  deviceId: string;
  uid: string;
  secretHash: string | null;
  requestKey: string | null;
  label: string | null;
  lastDay: string | null;
  createdAt: Timestamp;
  expiresAt: Timestamp | null;
  /** auth_time (integer seconds) the device is bound to now; null for a cancel mark. */
  authTimeKey: number | null;
  endedAt: Timestamp | null;
  endReason: EndReason | null;
}

/** all = D3 all, admin = D6, ops = scripts/end-remembered-sessions (endAllSessionsForUid; no prepare step). */
export type EndRequestKind = "all" | "admin" | "ops";
export interface EndRequestDoc {
  kind: EndRequestKind;
  state: "issued" | "expired" | "done";
  issuedAt: Timestamp;
  byAccountId: string;
  byUid: string;
  byAuthTime: number;
  targetAccountId: string;
  targetUid: string;
  reason: string | null;
  endedAt?: Timestamp | null;
}

export const devicesCol = (uid: string) => db.collection(`authAccounts/${uid}/devices`);
export const deviceRef = (uid: string, deviceId: string) => devicesCol(uid).doc(deviceId);
export const endRequestsCol = (uid: string) => db.collection(`authAccounts/${uid}/endRequests`);
export const endRequestRef = (uid: string, requestId: string) => endRequestsCol(uid).doc(requestId);

export const tsMs = (v: unknown): number | null => {
  const f = (v as { toMillis?: () => number } | null | undefined)?.toMillis;
  return typeof f === "function" ? f.call(v) : null;
};

/** B 활성: not ended AND expiresAt > now (lists, rebind and the 10-device count; independent of the sweep). */
export function isActiveDevice(d: Pick<DeviceDoc, "endedAt" | "expiresAt"> | null | undefined, nowMs = Date.now()): boolean {
  if (!d || d.endedAt) return false;
  const exp = tsMs(d.expiresAt);
  return exp !== null && exp > nowMs;
}

// ---------- feature switch (F) ----------

export type RememberSwitch = "off" | "on" | "paused";
export const featuresRef = () => db.doc("settings/features");

/** Effective switch from settings/features: on | paused, or off (default); once opened, off behaves as paused. */
export function rememberSwitchOf(d: Record<string, unknown> | undefined): RememberSwitch {
  const raw = d?.rememberDevice;
  if (raw === "on") return "on";
  if (raw === "paused") return "paused";
  return d?.rememberDeviceOpenedAt ? "paused" : "off";
}

/**
 * Read the switch (in `tx` when given). A read error propagates: a gate (D1-D6) must never turn a transient
 * failure into remember_disabled, and inside a transaction the error must reach the retry logic.
 */
export async function readRememberSwitch(tx?: Transaction): Promise<RememberSwitch> {
  const snap = tx ? await tx.get(featuresRef()) : await featuresRef().get();
  return rememberSwitchOf(snap.data());
}

/** Informational reads only (getLoginStage, getMyAccount): any read problem counts as off (the screen hides the option). */
export async function readRememberSwitchForDisplay(): Promise<RememberSwitch> {
  try {
    return await readRememberSwitch();
  } catch {
    return "off";
  }
}

// ---------- last day and expiry (A, C 만료 상한) ----------

/** Church date ("today") of a login: the Pacific date of its auth_time. */
export const loginChurchDate = (authTime: number) => pacificDate(new Date(authTime * 1000));

/** Allowed range of the last day for a login: tomorrow .. today + 365 (church dates of the login). */
export function lastDayRange(authTime: number): { min: string; max: string } {
  const today = loginChurchDate(authTime);
  return { min: addDays(today, 1), max: addDays(today, REMEMBER.maxLastDayOffset) };
}

/** Expiry of a last day: next day 00:00 America/Los_Angeles, cut to auth_time + 366 days. */
export function expiryFor(authTime: number, lastDay: string): number {
  return Math.min(pacificMidnightMs(addDays(lastDay, 1)), (authTime + REMEMBER.maxDays * 86400) * 1000);
}

// ---------- shared writes ----------

/** users/{accountId}.sessionsChangedAt: the signal that makes every listening device re-evaluate its rules (E). */
export function signalSessionsChanged(tx: Transaction, accountId: string) {
  tx.set(userRef(accountId), { sessionsChangedAt: FieldValue.serverTimestamp() }, { merge: true });
}

export const rememberKeyPath = (authTime: number | string) => new FieldPath("rememberUntil", String(authTime));

/** Set rememberUntil[key] = value with a field update (other keys untouched). */
export function setRememberKey(tx: Transaction, ref: DocumentReference, authTime: number | string, value: Timestamp | FieldValue) {
  tx.update(ref, rememberKeyPath(authTime), value);
}

/** Non-ended device docs of a login (transaction read; call before any write). */
export async function readOpenDevicesTx(tx: Transaction, uid: string): Promise<QueryDocumentSnapshot[]> {
  const snap = await tx.get(devicesCol(uid).where("endedAt", "==", null));
  return snap.docs;
}

/** End one device doc (no other writes). */
export function endDeviceDoc(tx: Transaction, ref: DocumentReference, reason: EndReason, at: Timestamp = Timestamp.now()) {
  tx.update(ref, { endedAt: at, endReason: reason });
}

// ---------- retirement (E, 9.11, 9.12) ----------

/** What a retire transaction must read before its writes: the non-ended devices of the login it retires. */
export interface RetireDevices {
  uid: string | null;
  docs: QueryDocumentSnapshot[];
}

/** Read (before any write) the devices of the login a retire transaction is going to retire. */
export async function readRetireDevicesTx(tx: Transaction, uid: string | null | undefined): Promise<RetireDevices> {
  if (!uid) return { uid: null, docs: [] };
  return { uid, docs: await readOpenDevicesTx(tx, uid) };
}

/**
 * Same transaction as the retire write: retiredFor on the login and its active devices ended with the same reason
 * (account_ended / password_changed), plus one audit entry when any device was ended. Keys need no end mark: the
 * retired login is refused before C is looked at. `admin_set_expired` (9.14.2 유효 기간) keeps that retiredFor; the
 * device end reason list of B has no such value, so its devices end as `password_changed` (a password lifecycle end).
 */
export function applyRetireDevices(tx: Transaction, prep: RetireDevices, retiredFor: RetiredFor, accountId: string) {
  if (!prep.uid) return;
  tx.set(authAccountRef(prep.uid), { retiredFor }, { merge: true });
  const reason: EndReason = retiredFor === "admin_set_expired" ? "password_changed" : retiredFor;
  const nowMs = Date.now();
  const ended: string[] = [];
  for (const d of prep.docs) {
    if (!isActiveDevice(d.data() as DeviceDoc, nowMs)) continue;
    endDeviceDoc(tx, d.ref, reason);
    ended.push(d.id);
  }
  if (ended.length) {
    writeAudit(tx, {
      action: "remember_ended_by_retire",
      actor: "system",
      target: `users/${accountId}`,
      details: { authUid: prep.uid, deviceIds: ended, endReason: reason, retiredFor },
    });
  }
}

// ---------- "end every session" (D3 all, D6, scripts/end-remembered-sessions) ----------

/**
 * End every session of a login in the caller's transaction: active devices -> `reason`, sessionsEndedAt = commit
 * time (C 1; never the function clock), signal. `open` comes from readOpenDevicesTx in the same transaction.
 */
export function endAllSessionsTx(tx: Transaction, uid: string, accountId: string, open: QueryDocumentSnapshot[], reason: "released_all" | "admin_released"): string[] {
  const nowMs = Date.now();
  const ended: string[] = [];
  for (const d of open) {
    if (!isActiveDevice(d.data() as DeviceDoc, nowMs)) continue;
    endDeviceDoc(tx, d.ref, reason);
    ended.push(d.id);
  }
  tx.update(authAccountRef(uid), { sessionsEndedAt: FieldValue.serverTimestamp() });
  signalSessionsChanged(tx, accountId);
  return ended;
}

/**
 * Operator path (scripts/end-remembered-sessions, 9.10.2 F 되돌리기 하한): the same "end every session" transaction as
 * D3 all (devices -> released_all, sessionsEndedAt = commit time, signal, audit) for one login, WITHOUT the
 * prepare/execute record check of the callables (never exposed as a callable). Idempotent on requestId: the record
 * authAccounts/{uid}/endRequests/{requestId} (kind "ops") is written in the same transaction; a resend returns its
 * result without moving the boundary again. A login that is not active is skipped (already refused by C's
 * preconditions). Auth refresh tokens are not revoked.
 */
export async function endAllSessionsForUid(
  uid: string,
  opts: { operator: string; reason: string; requestId: string },
): Promise<{ state: "done" | "skipped"; endedAt: number | null; deviceIds: string[]; already: boolean }> {
  if (!uid || !opts.requestId || !opts.operator) throw new Error("uid, operator and requestId are required");
  const ref = endRequestRef(uid, opts.requestId);
  const r = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() as EndRequestDoc | undefined;
    const login = (await tx.get(authAccountRef(uid))).data() as { status?: string; accountId?: string } | undefined;
    const open = await readOpenDevicesTx(tx, uid);
    if (cur) {
      if (cur.kind !== "ops" || cur.targetUid !== uid) throw new Error(`request_mismatch: ${opts.requestId} is another request`);
      return { state: "done" as const, already: true, deviceIds: [] as string[] };
    }
    if (!login || login.status !== "active" || !login.accountId) return { state: "skipped" as const, already: false, deviceIds: [] as string[] };
    const deviceIds = endAllSessionsTx(tx, uid, login.accountId, open, "released_all");
    tx.set(ref, {
      kind: "ops",
      state: "done",
      issuedAt: FieldValue.serverTimestamp(),
      byAccountId: null,
      byUid: null,
      byAuthTime: null,
      byOperator: opts.operator,
      targetAccountId: login.accountId,
      targetUid: uid,
      reason: opts.reason ?? null,
      endedAt: FieldValue.serverTimestamp(),
    });
    writeAudit(tx, {
      action: "remember_release_all",
      actor: "operator",
      target: `users/${login.accountId}`,
      reason: opts.reason ?? null,
      details: { operator: opts.operator, requestId: opts.requestId, authUid: uid, deviceIds },
    });
    return { state: "done" as const, already: false, deviceIds };
  });
  const endedAt = r.state === "done" ? tsMs((await ref.get()).get("endedAt")) : null;
  return { ...r, endedAt };
}

// ---------- deleting a retired login (9.14.10 D, 9.11 뒷정리) ----------

/** Delete a retired/abandoned login doc together with its devices and endRequests subcollections. */
export async function deleteLoginAccountTree(uid: string): Promise<boolean> {
  const ref = authAccountRef(uid);
  const snap = await ref.get();
  const status = snap.get("status");
  if (snap.exists && status !== "retired" && status !== "abandoned") return false;
  for (const col of [devicesCol(uid), endRequestsCol(uid)]) {
    for (;;) {
      const page = await col.limit(400).get();
      if (page.empty) break;
      const b = db.batch();
      page.docs.forEach((d) => b.delete(d.ref));
      await b.commit();
    }
  }
  if (snap.exists) {
    // Re-check right before deleting the parent (it must still be retired/abandoned).
    await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      const st = cur.get("status");
      if (cur.exists && (st === "retired" || st === "abandoned")) tx.delete(ref);
    });
  }
  return true;
}

// ---------- labels and ids ----------

export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const REQUEST_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** B: label (browser and OS summary) cut to 40 characters; control characters removed. */
export function cleanLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? Array.from(s).slice(0, REMEMBER.labelMax).join("") : null;
}
