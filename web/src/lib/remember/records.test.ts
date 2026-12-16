import { describe, expect, it } from "vitest";
import {
  applyLogoutResults, applyReleaseResults, applyUndoResult, claimInflight, dropUid, INFLIGHT_MS, isInflight, onLoginCommit,
  onLogoutPress, onPendingFinish, onRefusal, pendingToUndo, planSessionLoad, releaseInflight, releaseItemOf,
  type DeviceRecord, type Records,
} from "./records";

const NOW = Date.UTC(2026, 11, 15, 18);
const FUTURE = NOW + 30 * 86_400_000;

function rec(p: Partial<DeviceRecord> & Pick<DeviceRecord, "deviceId" | "state">): DeviceRecord {
  return { uid: "u1", secret: "s", authTimeKey: 100, expiresAt: FUTURE, lastDay: "2027-01-14", requestKey: "k", createdAt: 1, ...p };
}
const all = (...rs: DeviceRecord[]): Records => Object.fromEntries(rs.map((r) => [r.deviceId, r]));

describe("B login screen submit (onLoginCommit)", () => {
  it("turns every record of the new uid into a cleanup release with the expected key", () => {
    const out = onLoginCommit(all(rec({ deviceId: "a", state: "active", authTimeKey: 90 }), rec({ deviceId: "p", state: "pending", authTimeKey: 95 })), "u1", null, NOW);
    expect(out.a).toMatchObject({ state: "release_pending", cause: "cleanup", expectAuthTime: 90 });
    expect(out.p).toMatchObject({ state: "release_pending", cause: "cleanup", expectAuthTime: 95 });
  });

  it("user / logout releases of the same uid become cleanup (keeping their expected key)", () => {
    const out = onLoginCommit(all(rec({ deviceId: "l", state: "release_pending", cause: "logout", expectAuthTime: 80, startedAuthTime: 80, startedSeq: 3 })), "u1", null, NOW);
    expect(out.l).toMatchObject({ cause: "cleanup", expectAuthTime: 80 });
  });

  it("drops other uids' holding records, keeps their release_pending, drops expired ones", () => {
    const out = onLoginCommit(all(
      rec({ uid: "u2", deviceId: "x", state: "active" }),
      rec({ uid: "u2", deviceId: "y", state: "release_pending", cause: "cleanup", expectAuthTime: 7 }),
      rec({ uid: "u2", deviceId: "z", state: "release_pending", cause: "cleanup", expiresAt: NOW - 1 }),
    ), "u1", null, NOW);
    expect(Object.keys(out).sort()).toEqual(["y"]);
  });

  it("a leftover logout pending of another uid keeps that uid's records as release_pending(logout)", () => {
    const out = onLoginCommit(all(rec({ uid: "u2", deviceId: "x", state: "active", authTimeKey: 55 })), "u1", "u2", NOW);
    expect(out.x).toMatchObject({ state: "release_pending", cause: "logout", expectAuthTime: 55 });
  });
});

describe("B session load (planSessionLoad)", () => {
  const ctx = { uid: "u1", authTime: 100, seq: 5 };

  it("same session pending -> D1 retry; older pending -> cleanup", () => {
    const p = planSessionLoad(all(rec({ deviceId: "p", state: "pending", authTimeKey: 100 })), ctx, NOW);
    expect(p.retryRegister?.deviceId).toBe("p");
    const q = planSessionLoad(all(rec({ deviceId: "p", state: "pending", authTimeKey: 90 })), ctx, NOW);
    expect(q.retryRegister).toBeNull();
    expect(q.records.p).toMatchObject({ state: "release_pending", cause: "cleanup", expectAuthTime: 90 });
    expect(q.release.map((r) => r.deviceId)).toEqual(["p"]);
  });

  it("undo_pending of this session -> undo_register; of an older session -> cleanup", () => {
    expect(planSessionLoad(all(rec({ deviceId: "u", state: "undo_pending", authTimeKey: 100 })), ctx, NOW).undo?.deviceId).toBe("u");
    const q = planSessionLoad(all(rec({ deviceId: "u", state: "undo_pending", authTimeKey: 99 })), ctx, NOW);
    expect(q.undo).toBeNull();
    expect(q.records.u.cause).toBe("cleanup");
  });

  it("active bound to an older auth_time of this uid is a rebind (D2) candidate", () => {
    expect(planSessionLoad(all(rec({ deviceId: "a", state: "active", authTimeKey: 90 })), ctx, NOW).rebind?.deviceId).toBe("a");
    expect(planSessionLoad(all(rec({ deviceId: "a", state: "active", authTimeKey: 100 })), ctx, NOW).rebind).toBeNull();
  });

  it("user / logout releases from another session (auth_time or seq differs) become cleanup", () => {
    const sameSec = planSessionLoad(all(rec({ deviceId: "r", state: "release_pending", cause: "user", startedAuthTime: 100, startedSeq: 4, expectAuthTime: null })), ctx, NOW);
    expect(sameSec.records.r).toMatchObject({ cause: "cleanup", expectAuthTime: 100 });
    const mine = planSessionLoad(all(rec({ deviceId: "r", state: "release_pending", cause: "user", startedAuthTime: 100, startedSeq: 5 })), ctx, NOW);
    expect(mine.records.r.cause).toBe("user");
  });

  it("expired release_pending is dropped, not sent; at most 10 oldest first; other uids untouched", () => {
    const many = Array.from({ length: 12 }, (_, i) => rec({ deviceId: `d${i}`, state: "release_pending", cause: "cleanup", expectAuthTime: 1, createdAt: 100 - i }));
    const p = planSessionLoad(all(...many, rec({ deviceId: "old", state: "release_pending", cause: "cleanup", expiresAt: NOW - 1 }), rec({ uid: "u2", deviceId: "o", state: "release_pending", cause: "cleanup" })), ctx, NOW);
    expect(p.records.old).toBeUndefined();
    expect(p.release).toHaveLength(10);
    expect(p.release[0].deviceId).toBe("d11");
    expect(p.release.some((r) => r.uid !== "u1")).toBe(false);
  });

  it("unknown last day falls back to lastDay + 1 at 00:00 PT", () => {
    const p = planSessionLoad(all(rec({ deviceId: "e", state: "release_pending", cause: "cleanup", expiresAt: null, lastDay: "2026-12-14" })), ctx, NOW);
    expect(p.records.e).toBeUndefined();
  });
});

describe("D3 item results", () => {
  const ctx = { uid: "u1", authTime: 100, seq: 5, rememberChosen: true };

  it("confirmed results drop the item; a user release of this device in its session logs out", () => {
    const r = rec({ deviceId: "a", state: "release_pending", cause: "user", startedAuthTime: 100, startedSeq: 5, authTimeKey: 100 });
    const out = applyReleaseResults(all(r), [{ deviceId: "a", result: "ended" }], ctx);
    expect(out.records.a).toBeUndefined();
    expect(out.logoutUser).toBe(true);
  });

  it("finding 10: this device's user release logs out even when the device is still bound to an older key (D2 failed)", () => {
    // re-auth moved the session to auth_time 100 but D2 failed with a connection error: the record stays on key 90
    const r = rec({ deviceId: "a", state: "release_pending", cause: "user", startedAuthTime: 100, startedSeq: 5, authTimeKey: 90 });
    expect(applyReleaseResults(all(r), [{ deviceId: "a", result: "ended" }], ctx).logoutUser).toBe(true);
    expect(applyReleaseResults(all(r), [{ deviceId: "a", result: "already_ended" }], ctx).logoutUser).toBe(true);
    // started in another session (auth_time or seq differ): never
    const later = { ...r, startedAuthTime: 90 };
    expect(applyReleaseResults(all(later), [{ deviceId: "a", result: "ended" }], ctx).logoutUser).toBe(false);
  });

  it("a cleanup or a later-session retry never logs out", () => {
    const r = rec({ deviceId: "a", state: "release_pending", cause: "user", startedAuthTime: 100, startedSeq: 4, authTimeKey: 100 });
    expect(applyReleaseResults(all(r), [{ deviceId: "a", result: "already_ended" }], ctx).logoutUser).toBe(false);
    const c = rec({ deviceId: "c", state: "release_pending", cause: "cleanup", expectAuthTime: 90 });
    expect(applyReleaseResults(all(c), [{ deviceId: "c", result: "cancel_marked" }], ctx).logoutUser).toBe(false);
  });

  it("moved to another (older) key: fix the expected key and resend once", () => {
    const c = rec({ deviceId: "c", state: "release_pending", cause: "cleanup", expectAuthTime: 80 });
    const once = applyReleaseResults(all(c), [{ deviceId: "c", result: "moved", authTimeKey: 90 }], ctx);
    expect(once.resend[0]).toMatchObject({ expectAuthTime: 90, movedRetried: true });
    const twice = applyReleaseResults(once.records, [{ deviceId: "c", result: "moved", authTimeKey: 95 }], ctx);
    expect(twice.resend).toHaveLength(0);
  });

  it("moved to our own key: back to active when remembered and no other record, else undo_register", () => {
    const c = rec({ deviceId: "c", state: "release_pending", cause: "cleanup", expectAuthTime: 80 });
    const back = applyReleaseResults(all(c), [{ deviceId: "c", result: "moved", authTimeKey: 100 }], ctx);
    expect(back.records.c).toMatchObject({ state: "active", authTimeKey: 100 });
    expect(back.records.c.cause).toBeUndefined();
    const other = rec({ deviceId: "p", state: "pending", authTimeKey: 100 });
    const undo = applyReleaseResults(all(c, other), [{ deviceId: "c", result: "moved", authTimeKey: 100 }], ctx);
    expect(undo.undo[0]).toMatchObject({ deviceId: "c", undo: true });
    const notChosen = applyReleaseResults(all(c), [{ deviceId: "c", result: "moved", authTimeKey: 100 }], { ...ctx, rememberChosen: false });
    expect(notChosen.records.c.undo).toBe(true);
  });

  it("user items send no expected key, cleanup / logout always do", () => {
    expect(releaseItemOf(rec({ deviceId: "a", state: "release_pending", cause: "user", expectAuthTime: 5 }))).toEqual({ deviceId: "a" });
    expect(releaseItemOf(rec({ deviceId: "a", state: "release_pending", cause: "cleanup", expectAuthTime: 5 }))).toEqual({ deviceId: "a", expectAuthTime: 5 });
  });

  it("undo_register: ok / device_ended drop; remember_conflict becomes a cleanup with the returned key", () => {
    const u = rec({ deviceId: "u", state: "undo_pending", authTimeKey: 100 });
    expect(applyUndoResult(all(u), "u", "ok").u).toBeUndefined();
    expect(applyUndoResult(all(u), "u", "device_ended").u).toBeUndefined();
    expect(applyUndoResult(all(u), "u", "remember_conflict", 120).u).toMatchObject({ cause: "cleanup", expectAuthTime: 120, state: "release_pending" });
  });
});

describe("D4 logout and E refusal / pending", () => {
  const ctx = { uid: "u1", authTime: 100, seq: 5 };

  it("[로그아웃]: every record of the uid -> release_pending(logout) with the key at the start", () => {
    const out = onLogoutPress(all(
      rec({ deviceId: "a", state: "active", authTimeKey: 100 }),
      rec({ deviceId: "p", state: "pending", authTimeKey: 77 }),
      rec({ uid: "u2", deviceId: "o", state: "active" }),
    ), ctx);
    expect(out.a).toMatchObject({ cause: "logout", expectAuthTime: 100, startedAuthTime: 100, startedSeq: 5 });
    expect(out.p.expectAuthTime).toBe(100); // pending: the current auth_time
    expect(out.o.state).toBe("active");
  });

  it("logout results: moved to a key <= ours resends once, newer drops", () => {
    const r = rec({ deviceId: "a", state: "release_pending", cause: "logout", expectAuthTime: 90 });
    const older = applyLogoutResults(all(r), [{ deviceId: "a", result: "moved", authTimeKey: 95 }], 100);
    expect(older.resend[0].expectAuthTime).toBe(95);
    const newer = applyLogoutResults(all(r), [{ deviceId: "a", result: "moved", authTimeKey: 150 }], 100);
    expect(newer.records.a).toBeUndefined();
    expect(applyLogoutResults(all(r), [{ deviceId: "a", result: "ended" }], 100).records.a).toBeUndefined();
  });

  it("refusal: holding records go; release_pending only for login_not_active", () => {
    const rs = all(rec({ deviceId: "a", state: "active" }), rec({ deviceId: "r", state: "release_pending", cause: "cleanup" }));
    expect(Object.keys(onRefusal(rs, "u1", "session_released"))).toEqual(["r"]);
    expect(Object.keys(onRefusal(rs, "u1", "login_not_active"))).toEqual([]);
  });

  it("pending finish converts to logout releases with the key at finish time (after a D2 move)", () => {
    const out = onPendingFinish(all(rec({ deviceId: "a", state: "active", authTimeKey: 130 })), "u1", { authTime: 130, seq: 9 });
    expect(out.a).toMatchObject({ state: "release_pending", cause: "logout", expectAuthTime: 130, startedAuthTime: 130, startedSeq: 9 });
  });
});

describe("D1 in flight across tabs (finding 10)", () => {
  const ctx = { uid: "u1", authTime: 100, seq: 5 };
  const pending = rec({ deviceId: "p", state: "pending", authTimeKey: 100 });

  it("a fresh claim by another tab blocks a second claim; an old one (past INFLIGHT_MS) does not", () => {
    const a = claimInflight(all(pending), "p", "tabA", NOW)!;
    expect(isInflight(a.p, NOW + 1000)).toBe(true);
    expect(claimInflight(a, "p", "tabB", NOW + 1000)).toBeNull();
    expect(claimInflight(a, "p", "tabA", NOW + 1000)?.p.inflight).toEqual({ id: "tabA", at: NOW + 1000 }); // own re-claim
    expect(claimInflight(a, "p", "tabB", NOW + INFLIGHT_MS)?.p.inflight?.id).toBe("tabB");
    expect(claimInflight(all(rec({ deviceId: "x", state: "active" })), "x", "tabB", NOW)).toBeNull();
  });

  it("the session load does not resend a pending whose send is in flight in any tab", () => {
    const a = claimInflight(all(pending), "p", "tabA", NOW)!;
    expect(planSessionLoad(a, ctx, NOW + 1000).retryRegister).toBeNull();
    expect(planSessionLoad(a, ctx, NOW + 1000).records.p.state).toBe("pending");
    expect(planSessionLoad(a, ctx, NOW + INFLIGHT_MS + 1).retryRegister?.deviceId).toBe("p");
    expect(planSessionLoad(all(pending), ctx, NOW).retryRegister?.deviceId).toBe("p");
  });

  it("tab B never moves tab A's in-flight pending to undo_pending; its own unknown result does", () => {
    const a = claimInflight(all(pending), "p", "tabA", NOW)!;
    expect(pendingToUndo(a, "p", "tabB", NOW + 1000).p.state).toBe("pending");
    const b = claimInflight(all(pending), "p", "tabB", NOW)!;
    const u = pendingToUndo(b, "p", "tabB", NOW + 1000);
    expect(u.p.state).toBe("undo_pending");
    expect(u.p.inflight).toBeUndefined();
  });

  it("releasing a claim drops only the sender's own claim", () => {
    const a = claimInflight(all(pending), "p", "tabA", NOW)!;
    expect(releaseInflight(a, "p", "tabB").p.inflight?.id).toBe("tabA");
    expect(releaseInflight(a, "p", "tabA").p.inflight).toBeUndefined();
  });
});

describe("D3 all own logout record rules (finding 10)", () => {
  const r = all(
    rec({ deviceId: "a", state: "active" }),
    rec({ deviceId: "r", state: "release_pending", cause: "cleanup", expectAuthTime: 90 }),
    rec({ uid: "u2", deviceId: "o", state: "active" }),
  );
  it("released_unconfirmed follows B ③: holding records go, release_pending stays (not login_not_active)", () => {
    expect(Object.keys(onRefusal(r, "u1", "session_released")).sort()).toEqual(["o", "r"]);
  });
  it("done (all devices of the uid ended, G 기록 지움) drops the uid's records only", () => {
    expect(Object.keys(dropUid(r, "u1"))).toEqual(["o"]);
  });
});
