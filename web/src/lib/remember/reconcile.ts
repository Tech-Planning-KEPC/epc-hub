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
  if (sameLogin(sdk, record)) {
    // 3 (and after another tab's re-auth: the same lineage moved to a newer seq, so this tab follows it)
    const next = refreshedMySeq(sdk, record, mySeq);
    return next != null && next !== mySeq ? { kind: "ok", setMySeq: next } : { kind: "ok" };
  }
  // 4
  if (sdk.persistence === "session") {
    if (mySeq == null || record.seq > mySeq) return { kind: "sign_out_self" };
    return { kind: "stale" };
  }
  if (!i.reloadedForSeq) return { kind: "wait_then_reload" };
  if (sdk.authTime > (record.authTime ?? 0) && !i.busy) return { kind: "adopt" };
  return { kind: "stale" };
}

/**
 * The mySeq this tab should hold when its SDK login equals the shared record (E 맞추기 3). mySeq records the seq of
 * the login this tab holds; a re-auth in another tab moves the record to seq + 1 with the same loginSeq, and this
 * tab's SDK follows it (device-stored logins share one store), so mySeq follows too. It never moves past a newer
 * login of the same uid in the same second (loginSeq > mySeq) unless the SDK user comes from the shared device
 * store, where it is the recorded login by construction.
 */
export function refreshedMySeq(sdk: SdkLogin | null, record: StaffAuthRecord | null, mySeq: number | null): number | null {
  if (!sameLogin(sdk, record)) return mySeq;
  const rec = record!;
  if (mySeq == null) return rec.seq;
  if (mySeq >= rec.seq) return mySeq;
  if (mySeq >= rec.loginSeq) return rec.seq;
  if (sdk!.persistence === "local" && rec.persistence === "local") return rec.seq;
  return mySeq;
}

type Started = { uid: string; authTime: number; seq: number };

/**
 * Is the work started as `started` still in the current login (E: same uid and auth_time as the shared record, and
 * started inside the record's lineage: the request's seq and this tab's mySeq are both >= loginSeq)? A re-auth in
 * another tab changes auth_time; a newer login (even in the same second) raises loginSeq above both.
 */
export function sessionStillCurrent(started: Started, record: StaffAuthRecord | null, mySeq: number | null): boolean {
  if (!record?.uid) return false;
  return record.uid === started.uid && record.authTime === started.authTime
    && started.seq >= record.loginSeq && mySeq != null && mySeq >= record.loginSeq;
}

/** E 거부 처리: act on a refusal only when the record, this tab's SDK login and mySeq still hold the request's session. */
export function refusalApplies(started: Started, record: StaffAuthRecord | null, sdk: SdkLogin | null, mySeq: number | null): boolean {
  return sameLogin(sdk, record) && sessionStillCurrent(started, record, mySeq);
}

/** A refusal that did not apply re-checks the current login with load(); this many in a row at most (no recursion). */
export const REFUSAL_RELOADS_MAX = 2;
export const refusalReloadAllowed = (done: number) => done < REFUSAL_RELOADS_MAX;

/** A login lineage a flow may end: the record's login is ours when it is this uid with loginSeq <= seq. */
export interface Lineage {
  uid: string;
  seq: number;
}

/**
 * May a flow sign out the shared login? Only when the SDK user is one of `mine`: the login the flow moved in, or the
 * login the tab had when the flow started (same uid, loginSeq <= that seq). Another tab's newer login is left alone.
 */
export function ownsLineage(record: StaffAuthRecord | null, sdkUid: string | null, mine: Lineage[]): boolean {
  if (!sdkUid) return false;
  if (!record?.uid) return mine.some((l) => l.uid === sdkUid); // no record / logout record: an unrecorded SDK login
  if (record.uid !== sdkUid) return false;
  return mine.some((l) => l.uid === record.uid && record.loginSeq <= l.seq);
}

export type LogoutDecision =
  /** No SDK user in this tab: nothing to sign out, the record stays. */
  | "nothing"
  /** The shared login is not this tab's lineage (another tab logged in anew): leave it. */
  | "stale"
  /** Sign out without the D4 release (no session context, or this tab's SDK is not the recorded login). */
  | "signout"
  /** D4: release the uid's records with the current token, then sign out. */
  | "release";

/** D4 [로그아웃] under the lock (E): lineage = the uid and mySeq of the login this tab showed when it was pressed. */
export function decideLogout(lineage: Lineage | null, record: StaffAuthRecord | null, sdk: SdkLogin | null, hasCtx: boolean): LogoutDecision {
  if (!sdk) return "nothing";
  if (!lineage || lineage.uid !== sdk.uid) return "stale";
  if (!record?.uid) return "signout";
  if (record.uid !== lineage.uid || record.loginSeq > lineage.seq) return "stale";
  return hasCtx && sameLogin(sdk, record) ? "release" : "signout";
}

/** epcLoginConfirm (localStorage): a login screen submit moved in, its record conversion waits for confirmation. */
export interface LoginConfirm {
  uid: string;
  /** The seq the move wrote (= loginSeq of that login). */
  seq: number;
  /** The logout pending's uid seen at the move (B ⑤), null when there was none. */
  pendingUid: string | null;
}

/**
 * B ①⑤ after a getMyAccount allowed the session: convert only while the record is still that login (any later
 * re-auth keeps loginSeq) and this tab's SDK holds it; any other state drops the marker without touching records.
 */
export function decideLoginConfirm(m: LoginConfirm, record: StaffAuthRecord | null, sdkUid: string | null): "convert" | "drop" {
  return record?.uid === m.uid && record.loginSeq === m.seq && sdkUid === m.uid ? "convert" : "drop";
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

/**
 * The pressing tab saw its logout pending disappear (another tab processed it): a real new login (uid set,
 * loginSeq > seqAtPress) replaced it -> this tab says "다른 탭에서 새로 로그인해 이 탭의 로그아웃은 하지 않았습니다.";
 * otherwise the logout was finished elsewhere.
 */
export function pendingGoneOutcome(p: { seqAtPress: number }, record: StaffAuthRecord | null): "new_login" | "ended" {
  return record?.uid && record.loginSeq > p.seqAtPress ? "new_login" : "ended";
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
  | { kind: "refused" } // a session refusal for this login (E): log out, never resend
  | { kind: "target_changed" };

const FINAL = new Set(["request_expired", "request_unknown", "request_mismatch", "request_session_changed"]);

export function classifyAllExecute(r: { ok: true; state: string; endedAt?: number | null } | { ok: false; reason: string; connection: boolean; refusal?: boolean }, wasUnknown: boolean, own: boolean): AllOutcome {
  if (r.ok) return r.state === "done" ? { kind: "done", endedAt: r.endedAt ?? null } : { kind: "unknown" };
  if (r.reason === "target_changed") return { kind: "target_changed" };
  if (r.connection) return { kind: "unknown" };
  // request_* are final answers ("지금은 실행하지 않는다"): never resend; G shows the same message either way.
  if (FINAL.has(r.reason)) return { kind: "final_unknown" };
  // Own all after an unknown result: session_released may be our own commit -> this device out, the rest unconfirmed.
  if (own && wasUnknown && r.reason === "session_released") return { kind: "released_unconfirmed" };
  // Any other session refusal ends this login (G 거부 rows), before or after an unknown result.
  if (r.refusal) return { kind: "refused" };
  return wasUnknown ? { kind: "unknown" } : { kind: "failed" };
}
