import { describe, expect, it } from "vitest";
import {
  classifyAllExecute, decideLoginConfirm, decideLogout, decidePending, decidePendingCopy, holdsCurrentLogin, nextRecord,
  ownsLineage, pendingGoneOutcome, reconcile, refreshedMySeq, refusalApplies, refusalReloadAllowed, sessionStillCurrent,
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
  it("applies only while record and SDK hold the request's (uid, auth_time) inside its lineage", () => {
    const st = { uid: "u1", authTime: 100, seq: 5 };
    expect(refusalApplies(st, R({}), S(), 5)).toBe(true);
    expect(refusalApplies(st, R({ seq: 6, loginSeq: 6 }), S(), 5)).toBe(false); // same-second new login in another tab
    expect(refusalApplies(st, R({ authTime: 130, seq: 6, kind: "reauth" }), S({ authTime: 130 }), 6)).toBe(false); // late answer for the pre-reauth session
    expect(refusalApplies(st, null, S(), 5)).toBe(false);
    expect(refusalApplies(st, R({}), null, 5)).toBe(false);
  });

  it("finding 1: after a re-auth in another tab (seq + 1, same loginSeq) a refusal of the NEW session applies in this tab", () => {
    // Tab A re-authenticated: record seq 6, loginSeq 5, auth_time 130. Tab B's SDK follows (shared store); its mySeq
    // may still be 5 and the request started with seq 5. Exact seq equality made this never apply (endless reload).
    const rec = R({ authTime: 130, seq: 6, loginSeq: 5, kind: "reauth" });
    const st = { uid: "u1", authTime: 130, seq: 5 };
    expect(refusalApplies(st, rec, S({ authTime: 130 }), 5)).toBe(true);
    expect(refusalApplies(st, rec, S({ authTime: 130 }), 6)).toBe(true);
    // a tab whose SDK still has the pre-reauth token does not act
    expect(refusalApplies(st, rec, S({ authTime: 100 }), 5)).toBe(false);
  });

  it("sessionStillCurrent: same uid + auth_time, request and tab inside the lineage (mySeq >= loginSeq)", () => {
    const rec = R({ authTime: 130, seq: 6, loginSeq: 5, kind: "reauth" });
    expect(sessionStillCurrent({ uid: "u1", authTime: 130, seq: 5 }, rec, 5)).toBe(true);
    expect(sessionStillCurrent({ uid: "u1", authTime: 130, seq: 6 }, rec, 6)).toBe(true);
    expect(sessionStillCurrent({ uid: "u1", authTime: 100, seq: 5 }, rec, 5)).toBe(false);
    expect(sessionStillCurrent({ uid: "u1", authTime: 130, seq: 4 }, rec, 5)).toBe(false); // started before this login
    expect(sessionStillCurrent({ uid: "u1", authTime: 130, seq: 5 }, rec, null)).toBe(false);
    expect(sessionStillCurrent({ uid: "u1", authTime: 130, seq: 5 }, R({ uid: null, authTime: null, kind: "logout" }), 5)).toBe(false);
  });

  it("a refusal that did not apply re-checks at most REFUSAL_RELOADS_MAX times in a row", () => {
    expect(refusalReloadAllowed(0)).toBe(true);
    expect(refusalReloadAllowed(1)).toBe(true);
    expect(refusalReloadAllowed(2)).toBe(false);
    expect(refusalReloadAllowed(50)).toBe(false);
  });
});

describe("E 맞추기 3: mySeq follows the same lineage (finding 1)", () => {
  const base = { reloadedForSeq: false, busy: false };
  it("a re-auth in another tab (seq + 1, same loginSeq) moves mySeq to the record's seq", () => {
    const record = R({ authTime: 130, seq: 6, loginSeq: 5, kind: "reauth" });
    expect(reconcile({ ...base, mySeq: 5, sdk: S({ authTime: 130 }), record })).toEqual({ kind: "ok", setMySeq: 6 });
    expect(reconcile({ ...base, mySeq: 6, sdk: S({ authTime: 130 }), record })).toEqual({ kind: "ok" });
  });
  it("a same-second NEW login (loginSeq > mySeq) is not taken over by a session-only tab", () => {
    const record = R({ seq: 6, loginSeq: 6, persistence: "session" });
    expect(refreshedMySeq(S({ persistence: "session" }), record, 5)).toBe(5);
    expect(reconcile({ ...base, mySeq: 5, sdk: S({ persistence: "session" }), record })).toEqual({ kind: "ok" });
  });
  it("device-stored on both sides: the SDK user comes from the shared store, so it is the recorded login", () => {
    expect(refreshedMySeq(S(), R({ seq: 6, loginSeq: 6 }), 5)).toBe(6);
  });
  it("never moves back, never without a matching SDK login", () => {
    expect(refreshedMySeq(S(), R({ seq: 6 }), 9)).toBe(9);
    expect(refreshedMySeq(S({ authTime: 90 }), R({ seq: 6 }), 5)).toBe(5);
    expect(refreshedMySeq(null, R({ seq: 6 }), 5)).toBe(5);
    expect(refreshedMySeq(S(), R({ seq: 6 }), null)).toBe(6);
  });
});

describe("E lineage-guarded sign-out (findings 2, 6, 7)", () => {
  it("ownsLineage: the login this flow moved in, or the same uid with loginSeq <= ours", () => {
    expect(ownsLineage(R({ seq: 7, loginSeq: 7 }), "u1", [{ uid: "u1", seq: 7 }])).toBe(true); // moved in by us
    expect(ownsLineage(R({ seq: 8, loginSeq: 7, kind: "reauth" }), "u1", [{ uid: "u1", seq: 7 }])).toBe(true); // re-auth since
    expect(ownsLineage(R({ seq: 9, loginSeq: 9 }), "u1", [{ uid: "u1", seq: 7 }])).toBe(false); // another tab's newer login
    expect(ownsLineage(R({ uid: "u2", seq: 9, loginSeq: 9 }), "u2", [{ uid: "u1", seq: 7 }])).toBe(false); // another uid
    expect(ownsLineage(R({}), "u1", [])).toBe(false);
    expect(ownsLineage(R({}), null, [{ uid: "u1", seq: 7 }])).toBe(false);
    // the record and SDK disagree (a tab died between move and record): leave it
    expect(ownsLineage(R({ uid: "u2" }), "u1", [{ uid: "u1", seq: 99 }])).toBe(false);
    // no record / a logout record: only an SDK login of our uid
    expect(ownsLineage(null, "u1", [{ uid: "u1", seq: 0 }])).toBe(true);
    expect(ownsLineage(R({ uid: null, authTime: null, kind: "logout", seq: 9 }), "u2", [{ uid: "u1", seq: 7 }])).toBe(false);
  });

  it("decideLogout: D4 ends only the lineage this tab showed", () => {
    const lin = { uid: "u1", seq: 5 };
    expect(decideLogout(lin, R({}), S(), true)).toBe("release");
    // re-auth in another tab: same lineage, SDK follows -> release with the current session
    expect(decideLogout(lin, R({ authTime: 130, seq: 6, kind: "reauth" }), S({ authTime: 130 }), true)).toBe("release");
    // finding 6: a newer login of the SAME uid (loginSeq 6 > 5) is never signed out from here
    expect(decideLogout(lin, R({ authTime: 130, seq: 6, loginSeq: 6 }), S({ authTime: 130 }), true)).toBe("stale");
    expect(decideLogout(lin, R({ uid: "u2", seq: 6, loginSeq: 6 }), S({ uid: "u2" }), true)).toBe("stale");
    // finding 6: no session context (must-change screen): sign out only our lineage, never unconditionally
    expect(decideLogout(lin, R({}), S(), false)).toBe("signout");
    expect(decideLogout(lin, R({ seq: 6, loginSeq: 6 }), S(), false)).toBe("stale");
    expect(decideLogout(null, R({}), S(), false)).toBe("stale");
    // SDK not (yet) the recorded token: sign out without a release from a mismatched token
    expect(decideLogout(lin, R({ authTime: 130, seq: 6, kind: "reauth" }), S({ authTime: 100 }), true)).toBe("signout");
    // nothing to sign out in this tab: the record (maybe another tab's session-only login) stays
    expect(decideLogout(lin, R({}), null, true)).toBe("nothing");
    // a logout record but this tab's SDK still holds our uid
    expect(decideLogout(lin, R({ uid: null, authTime: null, kind: "logout", seq: 6 }), S(), true)).toBe("signout");
  });
});

describe("B ①⑤ login submit confirmation (finding 5)", () => {
  const m = { uid: "u1", seq: 7, pendingUid: "u0" };
  it("converts only while the record still is that login and this tab's SDK holds it", () => {
    expect(decideLoginConfirm(m, R({ seq: 7, loginSeq: 7 }), "u1")).toBe("convert");
    expect(decideLoginConfirm(m, R({ seq: 8, loginSeq: 7, kind: "reauth" }), "u1")).toBe("convert");
  });
  it("drops the marker (records and pending untouched) after a failed login or any newer login", () => {
    expect(decideLoginConfirm(m, R({ uid: null, authTime: null, kind: "logout", seq: 8, loginSeq: 7 }), null)).toBe("drop");
    expect(decideLoginConfirm(m, R({ seq: 8, loginSeq: 8 }), "u1")).toBe("drop");
    expect(decideLoginConfirm(m, R({ uid: "u2", seq: 8, loginSeq: 8 }), "u2")).toBe("drop");
    expect(decideLoginConfirm(m, R({ seq: 7, loginSeq: 7 }), "u2")).toBe("drop");
    expect(decideLoginConfirm(m, null, "u1")).toBe("drop");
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
  it("the pressing tab sees its pending cleared elsewhere: notice only for a real new login", () => {
    expect(pendingGoneOutcome({ seqAtPress: 5 }, R({ seq: 7, loginSeq: 7 }))).toBe("new_login");
    expect(pendingGoneOutcome({ seqAtPress: 5 }, R({ seq: 6, loginSeq: 5, kind: "reauth" }))).toBe("ended");
    expect(pendingGoneOutcome({ seqAtPress: 5 }, R({ uid: null, authTime: null, kind: "logout", seq: 6, loginSeq: 5 }))).toBe("ended");
    expect(pendingGoneOutcome({ seqAtPress: 5 }, null)).toBe("ended");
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
  it("finding 8: a session refusal is a logout, before or after an unknown result (never resent)", () => {
    for (const reason of ["session_expired", "remember_expired", "login_not_active", "unauthenticated"]) {
      expect(classifyAllExecute({ ok: false, reason, connection: false, refusal: true }, true, true).kind).toBe("refused");
      expect(classifyAllExecute({ ok: false, reason, connection: false, refusal: true }, false, false).kind).toBe("refused");
    }
    // D6 (not own): session_released is the admin's own session ending
    expect(classifyAllExecute({ ok: false, reason: "session_released", connection: false, refusal: true }, true, false).kind).toBe("refused");
    // own all, first send: nothing committed by us -> a plain refusal
    expect(classifyAllExecute({ ok: false, reason: "session_released", connection: false, refusal: true }, false, true).kind).toBe("refused");
    // own all after an unknown result keeps its special meaning
    expect(classifyAllExecute({ ok: false, reason: "session_released", connection: false, refusal: true }, true, true).kind).toBe("released_unconfirmed");
  });
  it("own all: a resend refused with session_released logs this device out, the rest unconfirmed", () => {
    expect(classifyAllExecute({ ok: false, reason: "session_released", connection: false }, true, true).kind).toBe("released_unconfirmed");
    expect(classifyAllExecute({ ok: false, reason: "target_changed", connection: false }, false, false).kind).toBe("target_changed");
  });
});
