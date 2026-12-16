import { describe, expect, it } from "vitest";
import {
  classifyAllExecute, decidePending, decidePendingCopy, holdsCurrentLogin, nextRecord, reconcile, refusalApplies,
  type LogoutPending, type SdkLogin, type StaffAuthRecord,
} from "./reconcile";

const R = (p: Partial<StaffAuthRecord>): StaffAuthRecord => ({ uid: "u1", authTime: 100, persistence: "local", kind: "login", seq: 5, loginSeq: 5, ...p });
const S = (p: Partial<SdkLogin> = {}): SdkLogin => ({ uid: "u1", authTime: 100, persistence: "local", ...p });

describe("E epcStaffAuth seq / loginSeq", () => {
  it("login sets loginSeq = new seq, reauth inherits it, logout keeps it", () => {
    const a = nextRecord(null, { uid: "u1", authTime: 1, persistence: "local", kind: "login" });
    expect(a).toMatchObject({ seq: 1, loginSeq: 1 });
    const b = nextRecord(a, { uid: "u1", authTime: 2, persistence: "local", kind: "reauth" });
    expect(b).toMatchObject({ seq: 2, loginSeq: 1 });
    const c = nextRecord(b, { uid: null, authTime: null, persistence: null, kind: "logout" });
    expect(c).toMatchObject({ seq: 3, loginSeq: 1, uid: null });
    expect(nextRecord(c, { uid: "u2", authTime: 9, persistence: "session", kind: "password_login" })).toMatchObject({ seq: 4, loginSeq: 4 });
  });
});

describe("E 탭과 공유 기록 맞추기", () => {
  const base = { mySeq: 5, reloadedForSeq: false, busy: false };
  it("1: no SDK user is fine (record untouched)", () => {
    expect(reconcile({ ...base, sdk: null, record: R({}) })).toEqual({ kind: "ok" });
  });
  it("2: no record yet (pre-1.26 login): write it", () => {
    expect(reconcile({ ...base, sdk: S(), record: null })).toEqual({ kind: "write_initial" });
  });
  it("3: same -> ok, adopting the seq when mySeq is missing", () => {
    expect(reconcile({ ...base, sdk: S(), record: R({}) })).toEqual({ kind: "ok" });
    expect(reconcile({ ...base, mySeq: null, sdk: S(), record: R({ seq: 8 }) })).toEqual({ kind: "ok", setMySeq: 8 });
  });
  it("4: a session-only login signs itself out when another tab logged in later", () => {
    expect(reconcile({ ...base, sdk: S({ persistence: "session", authTime: 90 }), record: R({ seq: 6 }) })).toEqual({ kind: "sign_out_self" });
    expect(reconcile({ ...base, mySeq: null, sdk: S({ persistence: "session", authTime: 90 }), record: R({}) })).toEqual({ kind: "sign_out_self" });
  });
  it("4: a device-stored login waits and reloads once, never signs out", () => {
    const sdk = S({ authTime: 90 });
    expect(reconcile({ ...base, sdk, record: R({}) })).toEqual({ kind: "wait_then_reload" });
    expect(reconcile({ ...base, reloadedForSeq: true, sdk, record: R({}) })).toEqual({ kind: "stale" });
  });
  it("4: after the reload, a newer SDK login (tab died before writing) is adopted unless an auth change runs", () => {
    const sdk = S({ authTime: 120, uid: "u2" });
    expect(reconcile({ ...base, reloadedForSeq: true, sdk, record: R({}) })).toEqual({ kind: "adopt" });
    expect(reconcile({ ...base, reloadedForSeq: true, busy: true, sdk, record: R({}) })).toEqual({ kind: "stale" });
  });
});

describe("E 거부 처리 (refusal under the lock)", () => {
  it("applies only when record and SDK still equal the request's (uid, auth_time, seq)", () => {
    const st = { uid: "u1", authTime: 100, seq: 5 };
    expect(refusalApplies(st, R({}), S())).toBe(true);
    expect(refusalApplies(st, R({ seq: 6 }), S())).toBe(false); // same-second re-login in another tab
    expect(refusalApplies(st, R({ authTime: 130, seq: 6, kind: "reauth" }), S({ authTime: 130 }))).toBe(false);
    expect(refusalApplies(st, null, S())).toBe(false);
  });
});

describe("E 로그아웃 대기 마무리", () => {
  const P = (p: Partial<LogoutPending> = {}): LogoutPending => ({ uid: "u1", authTime: 100, persistence: "local", seqAtPress: 5, tabId: "t1", pressedAt: 1000, ...p });
  const base = { authReady: true, mySeq: 5, myTabId: "t2", nowMs: 2000 };

  it("does nothing before Auth is ready", () => {
    expect(decidePending({ ...base, authReady: false, pending: P(), record: R({}), sdk: S() })).toEqual({ kind: "wait" });
  });
  it("the tab holding the lineage's current login finishes (any tab for device-stored logins)", () => {
    expect(decidePending({ ...base, pending: P(), record: R({}), sdk: S() })).toEqual({ kind: "finish" });
  });
  it("same lineage after a re-auth (authTime moved, loginSeq unchanged) still finishes with the current login", () => {
    const record = R({ authTime: 130, seq: 6, kind: "reauth", loginSeq: 5 });
    expect(decidePending({ ...base, mySeq: 6, pending: P(), record, sdk: S({ authTime: 130 }) })).toEqual({ kind: "finish" });
    // a tab still on the pre-reauth token does not
    expect(decidePending({ ...base, pending: P(), record, sdk: S() }).kind).toBe("keep");
  });
  it("a real new login (uid set, loginSeq > seqAtPress), even after a re-auth, is never signed out", () => {
    expect(decidePending({ ...base, pending: P(), record: R({ seq: 7, loginSeq: 6 }), sdk: S() })).toEqual({ kind: "new_login" });
    expect(decidePending({ ...base, pending: P(), record: R({ seq: 8, loginSeq: 6, kind: "reauth" }), sdk: S() })).toEqual({ kind: "new_login" });
    expect(decidePending({ ...base, pending: P(), record: R({ uid: "u2", seq: 6, loginSeq: 6 }), sdk: S() })).toEqual({ kind: "new_login" });
  });
  it("a logout record: convert and clear", () => {
    expect(decidePending({ ...base, pending: P(), record: R({ uid: null, authTime: null, kind: "logout", seq: 6 }), sdk: null })).toEqual({ kind: "logged_out" });
  });
  it("device-stored: a tab without the user (or with a stale mySeq) keeps the pending and rechecks", () => {
    expect(decidePending({ ...base, pending: P(), record: R({}), sdk: null })).toEqual({ kind: "keep", recheckMs: 5000 });
    expect(decidePending({ ...base, mySeq: 3, pending: P(), record: R({}), sdk: S() })).toEqual({ kind: "keep", recheckMs: 5000 });
  });
  it("session-only: only the pressing tab finishes; others wait for its tab lock to vanish (5 s recheck)", () => {
    const pending = P({ persistence: "session" });
    const sdk = S({ persistence: "session" });
    expect(decidePending({ ...base, myTabId: "t1", pending, record: R({ persistence: "session" }), sdk })).toEqual({ kind: "finish" });
    expect(decidePending({ ...base, pending, record: R({}), sdk, pressedTabAlive: true })).toEqual({ kind: "keep", recheckMs: 5000 });
    expect(decidePending({ ...base, pending, record: R({}), sdk: null, pressedTabAlive: false })).toEqual({ kind: "recheck_at", atMs: 7000 });
    expect(decidePending({ ...base, nowMs: 9000, pending, record: R({}), sdk: null, pressedTabAlive: false })).toEqual({ kind: "recheck_at", atMs: 14000 });
    expect(decidePending({ ...base, pending, record: R({}), sdk: null, pressedTabAlive: false, pressedTabGoneConfirmed: true })).toEqual({ kind: "gone" });
  });
  it("the pressing tab's sessionStorage copy: log out unless a real new login replaced it", () => {
    const copy = { uid: "u1", authTime: 100, seqAtPress: 5 };
    expect(decidePendingCopy(copy, null, S())).toBe("logout");
    expect(decidePendingCopy(copy, R({ uid: null, kind: "logout", seq: 6 }), S())).toBe("logout");
    expect(decidePendingCopy(copy, R({ seq: 7, loginSeq: 7 }), S())).toBe("drop");
    expect(decidePendingCopy(copy, R({}), null)).toBe("drop");
  });
  it("holdsCurrentLogin needs SDK = record and mySeq >= loginSeq", () => {
    expect(holdsCurrentLogin(S(), R({ loginSeq: 5 }), 5)).toBe(true);
    expect(holdsCurrentLogin(S(), R({ loginSeq: 5 }), 4)).toBe(false);
    expect(holdsCurrentLogin(S(), R({ loginSeq: 5 }), null)).toBe(false);
  });
});

describe("D3 all / D6 execute answers (G)", () => {
  it("done only for a done result", () => {
    expect(classifyAllExecute({ ok: true, state: "done", endedAt: 5 }, false, true)).toEqual({ kind: "done", endedAt: 5 });
  });
  it("connection errors are unknown; after unknown, other error codes stay unknown", () => {
    expect(classifyAllExecute({ ok: false, reason: "functions/unavailable", connection: true }, false, true).kind).toBe("unknown");
    expect(classifyAllExecute({ ok: false, reason: "aborted", connection: false }, true, false).kind).toBe("unknown");
    expect(classifyAllExecute({ ok: false, reason: "aborted", connection: false }, false, false).kind).toBe("failed");
  });
  it("request_* are final: no resend", () => {
    for (const r of ["request_expired", "request_unknown", "request_mismatch", "request_session_changed"]) {
      expect(classifyAllExecute({ ok: false, reason: r, connection: false }, true, true).kind).toBe("final_unknown");
    }
  });
  it("own all: a resend refused with session_released logs this device out, the rest unconfirmed", () => {
    expect(classifyAllExecute({ ok: false, reason: "session_released", connection: false }, true, true).kind).toBe("released_unconfirmed");
    expect(classifyAllExecute({ ok: false, reason: "target_changed", connection: false }, false, false).kind).toBe("target_changed");
  });
});
