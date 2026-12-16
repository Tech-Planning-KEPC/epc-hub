// 9.10.2 E IO: the 'epc-staff-auth' Web Lock, the shared record epcStaffAuth, mySeq / tabId / the logout pending,
// and the prepared auth (준비 인증): every login, TOTP step, re-auth and D7 new-uid login runs on a throwaway
// in-memory Auth instance; only the short move under the lock (setPersistence + updateCurrentUser) touches the
// shared staffAuth(). The decisions themselves are in reconcile.ts.
import { deleteApp, initializeApp } from "firebase/app";
import {
  browserLocalPersistence, browserSessionPersistence, connectAuthEmulator, inMemoryPersistence, initializeAuth,
  setPersistence, signOut, updateCurrentUser, type Auth, type User,
} from "firebase/auth";
import { app, emulators, staffAuth } from "../firebase";
import { ensureAppCheck } from "../firebaseConfig";
import { nextRecord, type AuthKind, type LoginConfirm, type LogoutPending, type Persistence, type SdkLogin, type StaffAuthRecord } from "./reconcile";

export const LOCK_NAME = "epc-staff-auth";
const AUTH_KEY = "epcStaffAuth";
const PENDING_KEY = "epcLogoutPending";
const COPY_KEY = "epcLogoutPendingCopy";
const MYSEQ_KEY = "epcMySeq";
const RELOADED_KEY = "epcReconcileReloaded";
const CONFIRM_KEY = "epcLoginConfirm";

import { hasLocks, randomB64 } from "./tabLock";

export { hasLocks, holdTabLock, randomB64, tabAlive, tabId } from "./tabLock";

export class LockTimeout extends Error {
  constructor() {
    super("lock_timeout");
  }
}

/** Run `fn` holding the shared lock. With `timeoutMs`, give up waiting (LockTimeout). No Web Locks: run directly. */
export async function withAuthLock<T>(fn: () => Promise<T> | T, timeoutMs?: number): Promise<T> {
  if (!hasLocks()) return fn();
  const ctrl = timeoutMs != null ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), Math.max(0, timeoutMs!)) : undefined;
  let entered = false;
  try {
    return await navigator.locks.request(LOCK_NAME, ctrl ? { signal: ctrl.signal } : {}, async () => {
      entered = true;
      clearTimeout(timer);
      return fn();
    });
  } catch (e) {
    if (!entered && ctrl?.signal.aborted) throw new LockTimeout();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- storage ----------

function readJson<T>(store: Storage, key: string): T | null {
  try {
    return JSON.parse(store.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}
function writeJson(store: Storage, key: string, v: unknown) {
  try {
    if (v == null) store.removeItem(key);
    else store.setItem(key, JSON.stringify(v));
  } catch {
    /* blocked storage */
  }
}

export const AUTH_RECORD_KEY = AUTH_KEY;
export const PENDING_RECORD_KEY = PENDING_KEY;
export const readAuthRecord = () => readJson<StaffAuthRecord>(localStorage, AUTH_KEY);
export const writeAuthRecord = (r: StaffAuthRecord) => writeJson(localStorage, AUTH_KEY, r);
export const readPending = () => readJson<LogoutPending>(localStorage, PENDING_KEY);
export const writePending = (p: LogoutPending | null) => writeJson(localStorage, PENDING_KEY, p);
export const readPendingCopy = () => readJson<{ uid: string; authTime: number; seqAtPress: number }>(sessionStorage, COPY_KEY);
export const writePendingCopy = (p: { uid: string; authTime: number; seqAtPress: number } | null) => writeJson(sessionStorage, COPY_KEY, p);

/** B ①⑤: a login screen submit moved in; its record conversion and pending consumption wait for a confirmed load. */
export const readLoginConfirm = () => readJson<LoginConfirm>(localStorage, CONFIRM_KEY);
export const writeLoginConfirm = (m: LoginConfirm | null) => writeJson(localStorage, CONFIRM_KEY, m);

export function readMySeq(): number | null {
  const v = Number(sessionStorage.getItem(MYSEQ_KEY));
  return sessionStorage.getItem(MYSEQ_KEY) != null && Number.isFinite(v) ? v : null;
}
export const setMySeq = (n: number) => sessionStorage.setItem(MYSEQ_KEY, String(n));

export const reloadedForSeq = (seq: number) => sessionStorage.getItem(RELOADED_KEY) === String(seq);
export const markReloadedForSeq = (seq: number) => sessionStorage.setItem(RELOADED_KEY, String(seq));

// ---------- random / hashing ----------

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- SDK login ----------

const persistenceKey = () => `firebase:authUser:${app.options.apiKey}:${app.name}`;

/** Which store holds the shared SDK login: sessionStorage (closes with the window) or the device. */
export function sdkPersistence(): Persistence {
  try {
    return sessionStorage.getItem(persistenceKey()) != null ? "session" : "local";
  } catch {
    return "local";
  }
}

export async function authTimeOf(u: User): Promise<number> {
  const r = await u.getIdTokenResult();
  return Number(r.claims.auth_time ?? Math.floor(new Date(r.authTime).getTime() / 1000));
}

/** This tab's SDK login with its auth_time (may refresh the ID token: call it OUTSIDE the lock). */
export async function sdkLogin(): Promise<SdkLogin | null> {
  const u = staffAuth().currentUser;
  if (!u || u.isAnonymous) return null;
  try {
    return { uid: u.uid, authTime: await authTimeOf(u), persistence: sdkPersistence() };
  } catch {
    return null;
  }
}

/** Record an auth change (under the lock): seq + 1, mySeq = the new seq. */
export function recordAuthChange(change: { uid: string | null; authTime: number | null; persistence: Persistence | null; kind: AuthKind }): StaffAuthRecord {
  const rec = nextRecord(readAuthRecord(), change);
  writeAuthRecord(rec);
  setMySeq(rec.seq);
  return rec;
}

/** signOut of the shared auth + the logout record (call under the lock). */
export async function signOutRecorded(): Promise<void> {
  await signOut(staffAuth()).catch(() => undefined);
  recordAuthChange({ uid: null, authTime: null, persistence: null, kind: "logout" });
}

// ---------- prepared auth ----------

export class PreparedTimeout extends Error {
  constructor() {
    super("prepared_timeout");
  }
}
export class StaleLogin extends Error {
  constructor() {
    super("stale_login");
  }
}

export interface Prepared {
  auth: Auth;
  abandoned: boolean;
  disposed: boolean;
  dispose(): Promise<void>;
}

/** A throwaway Auth on its own app name, inMemoryPersistence: writes no storage, cannot change the shared login. */
export function openPrepared(): Prepared {
  const side = initializeApp(app.options, `prep-${randomB64(9)}`);
  ensureAppCheck(side);
  const auth = initializeAuth(side, { persistence: inMemoryPersistence });
  if (emulators) connectAuthEmulator(auth, `http://${emulators.host}:${emulators.authPort}`, { disableWarnings: true });
  const p: Prepared = {
    auth,
    abandoned: false,
    disposed: false,
    dispose: async () => {
      if (p.disposed) return;
      p.disposed = true;
      await deleteApp(side).catch(() => undefined);
    },
  };
  return p;
}

export const PREPARED_TIMEOUT_MS = 30_000;

/** One Firebase call on the prepared auth, at most 30 s; on timeout the instance is abandoned and deleted. */
export async function preparedStep<T>(p: Prepared, work: Promise<T>, ms = PREPARED_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      p.abandoned = true;
      void p.dispose();
      reject(new PreparedTimeout());
    }, ms);
  });
  try {
    const r = await Promise.race([work, timeout]);
    if (p.abandoned) throw new PreparedTimeout();
    return r;
  } finally {
    clearTimeout(timer);
  }
}

const persistenceOf = (p: Persistence) => (p === "local" ? browserLocalPersistence : browserSessionPersistence);

export interface CommitOptions {
  persistence: Persistence;
  kind: AuthKind;
  /** epcStaffAuth.seq read when this auth request started. */
  startSeq: number;
  /** Re-auth: the shared login must still be this uid. */
  requireUid?: string;
  /** D7: when seq moved but the record already is this same new uid (another tab moved it), accept that. */
  acceptSameUid?: boolean;
  /**
   * Runs under the lock right after a successful move and record write (login submit: the confirmation marker).
   * Nothing that must survive a failed login may change here: records and the logout pending change only after the
   * new login is confirmed (B, E).
   */
  afterMove?: (rec: StaffAuthRecord) => void;
}

/**
 * Move a prepared login into the shared auth under the lock, only while the request is still current
 * (seq unchanged). setPersistence immediately followed by updateCurrentUser; if the second fails, signOut and
 * write a logout record so other tabs follow. The prepared instance is always deleted.
 */
export async function commitPrepared(p: Prepared, user: User, o: CommitOptions): Promise<"moved" | "accepted"> {
  const authTime = await authTimeOf(user);
  try {
    return await withAuthLock(async () => {
      if (p.abandoned) throw new PreparedTimeout();
      const rec = readAuthRecord();
      if ((rec?.seq ?? 0) !== o.startSeq) {
        if (o.acceptSameUid && rec?.uid === user.uid) {
          if (rec) setMySeq(rec.seq);
          return "accepted" as const;
        }
        throw new StaleLogin();
      }
      if (o.requireUid && (staffAuth().currentUser?.uid !== o.requireUid || user.uid !== o.requireUid)) throw new StaleLogin();
      await setPersistence(staffAuth(), persistenceOf(o.persistence));
      try {
        await updateCurrentUser(staffAuth(), user);
      } catch (e) {
        await signOutRecorded();
        throw e;
      }
      const moved = recordAuthChange({ uid: user.uid, authTime, persistence: o.persistence, kind: o.kind });
      o.afterMove?.(moved);
      return "moved" as const;
    });
  } finally {
    await p.dispose();
  }
}

/** The current epcStaffAuth seq (0 when none). */
export const currentSeq = () => readAuthRecord()?.seq ?? 0;
