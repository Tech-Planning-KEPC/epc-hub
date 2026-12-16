// 9.10.2 E: multi-tab rules as pure decisions. The shared login generation record `epcStaffAuth`, the per-tab
// `mySeq`, the logout pending `epcLogoutPending`, and the comparisons done under the 'epc-staff-auth' Web Lock.
// The IO (locks, storage, Firebase) lives in authSync.ts; this file only decides.

export type Persistence = "local" | "session";
export type AuthKind = "login" | "reauth" | "logout" | "password_login";

/** epcStaffAuth (localStorage). uid null = a logout record. */
export interface StaffAuthRecord {
  uid: string | null;
  authTime: number | null;
  persistence: Persistence | null;
  kind: AuthKind;
  seq: number;
  /** seq of the new login (login / password_login) that made the current login; reauth inherits it. */
  loginSeq: number;
}

/** This tab's SDK login (staffAuth().currentUser with its auth_time), or null. */
export interface SdkLogin {
  uid: string;
  authTime: number;
  persistence: Persistence;
}

/** epcLogoutPending (localStorage). */
export interface LogoutPending {
  uid: string;
  authTime: number;
  persistence: Persistence;
  seqAtPress: number;
  tabId: string;
  pressedAt: number;
}

/** Next record after an auth change made under the lock (E 탭 사이 잠금). */
export function nextRecord(prev: StaffAuthRecord | null, change: { uid: string | null; authTime: number | null; persistence: Persistence | null; kind: AuthKind }): StaffAuthRecord {
  const seq = (prev?.seq ?? 0) + 1;
  const newLogin = change.kind === "login" || change.kind === "password_login";
  const loginSeq = newLogin ? seq : change.kind === "logout" ? (prev?.loginSeq ?? 0) : (prev?.loginSeq ?? seq);
  return { ...change, seq, loginSeq };
}

export const sameLogin = (sdk: SdkLogin | null, rec: StaffAuthRecord | null) =>
  !!sdk && !!rec && rec.uid === sdk.uid && rec.authTime === sdk.authTime;

export type ReconcileAction =
  /** Nothing to do (also: SDK has no user -> login screen, record untouched). */
  | { kind: "ok"; setMySeq?: number }
  /** No record yet (logged in before 1.26): write the SDK state as the first record. */
  | { kind: "write_initial" }
  /** Session-only login and another tab logged in later: sign this tab out by itself. */
  | { kind: "sign_out_self" }
  /** Device-stored login: the SDK may be late. Veil, wait 3 s, then reload once per seq. */
  | { kind: "wait_then_reload" }
  /** After the wait and reload: adopt the newer SDK login as seq + 1 (a tab died between move and record). */
  | { kind: "adopt" }
  /** Otherwise: never sign out a device-stored login here; show "새로고침하세요". */
  | { kind: "stale" };

export interface ReconcileInput {
  sdk: SdkLogin | null;
  record: StaffAuthRecord | null;
  mySeq: number | null;
  /** This tab already waited and reloaded for this record seq (E 4, once per seq). */
  reloadedForSeq: boolean;
  /** An auth change (prepared login, reauth) is in progress in this tab. */
  busy: boolean;
}

/** E "탭과 공유 기록 맞추기" steps 1-4. */
export function reconcile(i: ReconcileInput): ReconcileAction {
  const { sdk, record, mySeq } = i;
  if (!sdk) return { kind: "ok" }; // 1
  if (!record) return { kind: "write_initial" }; // 2
  if (sameLogin(sdk, record)) return mySeq == null ? { kind: "ok", setMySeq: record.seq } : { kind: "ok" }; // 3
  // 4
  if (sdk.persistence === "session") {
    if (mySeq == null || record.seq > mySeq) return { kind: "sign_out_self" };
    return { kind: "stale" };
  }
  if (!i.reloadedForSeq) return { kind: "wait_then_reload" };
  if (sdk.authTime > (record.authTime ?? 0) && !i.busy) return { kind: "adopt" };
  return { kind: "stale" };
}

/** E 거부 처리: act on a refusal only when the record and this tab's login still equal the request's triple. */
export function refusalApplies(started: { uid: string; authTime: number; seq: number }, record: StaffAuthRecord | null, sdk: SdkLogin | null): boolean {
  if (!record || !sdk) return false;
  return record.uid === started.uid && record.authTime === started.authTime && record.seq === started.seq
    && sdk.uid === started.uid && sdk.authTime === started.authTime;
}

/** Does this tab hold the current login of the lineage (E: SDK = shared record, mySeq >= loginSeq)? */
export function holdsCurrentLogin(sdk: SdkLogin | null, record: StaffAuthRecord | null, mySeq: number | null): boolean {
  return sameLogin(sdk, record) && mySeq != null && mySeq >= record!.loginSeq;
}

export type PendingDecision =
  /** Auth not initialised yet: decide nothing. */
  | { kind: "wait" }
  /** This tab holds the lineage's current login: convert records, release (3 s, current token), signOut, clear. */
  | { kind: "finish" }
  /** A real new login (uid set, loginSeq > seqAtPress) replaced it: no signOut, clear, show the notice. */
  | { kind: "new_login" }
  /** The record is a logout record: convert the uid's records to release_pending(logout) and clear. */
  | { kind: "logged_out" }
  /** Same lineage, this tab does not hold it (yet): keep the pending, check again later. */
  | { kind: "keep"; recheckMs?: number }
  /** Session-only login, pressing tab's lock is gone: wait until `atMs`, then check again with pressedTabGone. */
  | { kind: "recheck_at"; atMs: number }
  /** Session-only login, pressing tab confirmed gone after the wait: clear without a server release. */
  | { kind: "gone" };

export interface PendingInput {
  pending: LogoutPending;
  record: StaffAuthRecord | null;
  sdk: SdkLogin | null;
  authReady: boolean;
  mySeq: number | null;
  myTabId: string;
  /** navigator.locks.query(): does `epc-tab-<pending.tabId>` still exist? undefined = not asked yet. */
  pressedTabAlive?: boolean;
  /** The 5-second recheck already happened and the lock was still missing. */
  pressedTabGoneConfirmed?: boolean;
  nowMs: number;
}

/** E "로그아웃 대기 마무리" (and G row) for the tab that got the lock first. */
export function decidePending(i: PendingInput): PendingDecision {
  const { pending: p, record, sdk } = i;
  if (!i.authReady) return { kind: "wait" };
  if (record?.uid && (record.uid !== p.uid || record.loginSeq > p.seqAtPress)) return { kind: "new_login" };
  if (!record?.uid) return { kind: "logged_out" };
  // Same lineage (record.uid === p.uid, loginSeq <= seqAtPress).
  const holds = holdsCurrentLogin(sdk, record, i.mySeq);
  if (p.persistence === "session") {
    if (i.myTabId === p.tabId) {
      if (holds) return { kind: "finish" };
      if (sdk && sdk.uid === p.uid) return { kind: "keep", recheckMs: 5000 };
      return { kind: "gone" }; // the pressing tab itself lost the session login: nothing left to sign out
    }
    if (i.pressedTabAlive === undefined) return { kind: "keep" };
    if (i.pressedTabAlive) return { kind: "keep", recheckMs: 5000 };
    if (i.pressedTabGoneConfirmed) return { kind: "gone" };
    return { kind: "recheck_at", atMs: Math.max(i.nowMs + 5000, p.pressedAt + 5000) };
  }
  if (holds) return { kind: "finish" };
  return { kind: "keep", recheckMs: 5000 }; // device-stored: one tab's view never proves another tab's login ended
}

/** The pressing tab's sessionStorage copy of a session-only pending (E): finish my own logout or drop the copy. */
export function decidePendingCopy(copy: { uid: string; authTime: number; seqAtPress: number }, record: StaffAuthRecord | null, sdk: SdkLogin | null): "logout" | "drop" {
  if (record?.uid && record.loginSeq > copy.seqAtPress) return "drop";
  return sdk && sdk.uid === copy.uid ? "logout" : "drop";
}

/** D3 all / D6: classify an execute answer (D6 마지막 문단, G). */
export type AllOutcome =
  | { kind: "done"; endedAt: number | null }
  | { kind: "final_unknown" } // request_* after an unknown result: stop, reload, special message
  | { kind: "failed" } // first send refused with an error code: nothing changed
  | { kind: "unknown" } // connection error, or any other error after an unknown result: resend the same id
  | { kind: "released_unconfirmed" } // own all: a resend got session_released
  | { kind: "target_changed" };

const FINAL = new Set(["request_expired", "request_unknown", "request_mismatch", "request_session_changed"]);

export function classifyAllExecute(r: { ok: true; state: string; endedAt?: number | null } | { ok: false; reason: string; connection: boolean }, wasUnknown: boolean, own: boolean): AllOutcome {
  if (r.ok) return r.state === "done" ? { kind: "done", endedAt: r.endedAt ?? null } : { kind: "unknown" };
  if (r.reason === "target_changed") return { kind: "target_changed" };
  if (r.connection) return { kind: "unknown" };
  // request_* are final answers ("지금은 실행하지 않는다"): never resend; G shows the same message either way.
  if (FINAL.has(r.reason)) return { kind: "final_unknown" };
  if (own && wasUnknown && r.reason === "session_released") return { kind: "released_unconfirmed" };
  return wasUnknown ? { kind: "unknown" } : { kind: "failed" };
}
