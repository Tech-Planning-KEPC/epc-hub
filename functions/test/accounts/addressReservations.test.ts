// Address reservations: primary login ids and login aliases share loginIds/{sha256} (design 9.14.7, 9.14.9, 9.14.10 E).
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/lib/firebase";
import { loginIdKey, loginIdRef, readReservationTx } from "../../src/accounts/loginIds";
import {
  loginAccountOf,
  lookupAddress,
  lookupAddressTx,
  prepareActivateAliasTx,
  prepareReleaseAliasTx,
  prepareReleaseAllAliasesTx,
  prepareReserveAliasTx,
  prepareSetActiveAliasTx,
  validLoginAlias,
} from "../../src/accounts/addressReservations";
import { resetEmulators, seedActiveAccount } from "../helpers";
import { reserveLoginId, seedUnregistered, user } from "./util";

const PERSONAL = "Holder.One@Example.com";
const NORM = "holder.one@example.com";

/** Registration-like flow: reserve pending for request `req` and set the account pending_approval in the same tx. */
async function reserve(accountId: string, address: string, requestId: string) {
  return db.runTransaction(async (tx) => {
    const r = await prepareReserveAliasTx(tx, { accountId, address, requestId });
    if (r.ok) {
      r.apply();
      tx.update(db.doc(`users/${accountId}`), { status: "pending_approval", currentRegistrationRequestId: requestId });
    }
    return r;
  });
}

async function activate(accountId: string, reservationId: string, requestId?: string) {
  return db.runTransaction(async (tx) => {
    const r = await prepareActivateAliasTx(tx, { accountId, reservationId, requestId });
    if (r.ok) {
      r.apply();
      tx.update(db.doc(`users/${accountId}`), { status: "active" });
    }
    return r;
  });
}

describe("address reservations", () => {
  beforeEach(async () => {
    await resetEmulators();
    await seedUnregistered("dept-a", "dept", "10.1");
    await seedUnregistered("dept-b", "dept", "10.2");
  });

  it("primary docs written before 1.19 (no kind) still resolve as primary/active", async () => {
    const l = await lookupAddress("TECH-PLANNING+dept-a@kepc.org");
    expect(l?.owner).toMatchObject({ accountId: "dept-a", kind: "primary", state: "active" });
    expect(loginAccountOf(l)?.accountId).toBe("dept-a");
    expect(await lookupAddress("not an address")).toBeNull();
  });

  it("reserve -> pending owner (conflict for others) -> activate -> active alias logs in", async () => {
    const r = await reserve("dept-a", PERSONAL, "req-1");
    expect(r).toMatchObject({ ok: true, sameAsPrimary: false, email: NORM, keyHash: loginIdKey(NORM) });
    const slot = (await loginIdRef(NORM).get()).data();
    expect(slot).toMatchObject({ accountId: "dept-a", email: NORM, kind: "alias", state: "pending", holderRound: 1, requestId: "req-1" });
    expect((await user("dept-a")).pendingLoginAlias).toMatchObject({ email: NORM, reservationId: (r as any).reservationId, requestId: "req-1" });

    let l = await lookupAddress(NORM);
    expect(l?.owner).toMatchObject({ accountId: "dept-a", kind: "alias", state: "pending", requestId: "req-1" });
    expect(loginAccountOf(l)).toBeNull(); // pending never logs in

    // Same request again: idempotent, same reservation.
    const again = await reserve("dept-a", NORM, "req-1");
    expect(again).toMatchObject({ ok: true, reservationId: (r as any).reservationId });

    // Another account is refused with public facts only.
    const c = await reserve("dept-b", NORM, "req-9");
    expect(c).toMatchObject({ ok: false, reason: "taken", conflict: { accountId: "dept-a", accountType: "dept", scopeCode: "10.1", kind: "alias", state: "pending", accountStatus: "pending_approval" } });
    expect(Object.keys((c as any).conflict).sort()).toEqual(["accountId", "accountStatus", "accountType", "kind", "label", "scopeCode", "state"]);

    // Activation of a different reservation id is refused; the exact one works.
    expect(await activate("dept-a", "nope")).toMatchObject({ ok: false, reason: "reservation_mismatch" });
    expect(await activate("dept-a", (r as any).reservationId, "req-other")).toMatchObject({ ok: false, reason: "reservation_mismatch" });
    expect(await activate("dept-a", (r as any).reservationId, "req-1")).toMatchObject({ ok: true, email: NORM });
    const u = await user("dept-a");
    expect(u.pendingLoginAlias).toBeNull();
    expect(u.loginAlias).toMatchObject({ email: NORM, keyHash: loginIdKey(NORM), reservationId: (r as any).reservationId, holderRound: 1, changedAt: null });
    expect((await loginIdRef(NORM).get()).data()).toMatchObject({ state: "active", requestId: null });
    l = await lookupAddress(NORM);
    expect(loginAccountOf(l)?.accountId).toBe("dept-a");
    expect(await validLoginAlias(u)).toMatchObject({ email: NORM });
    // Primary still resolves too.
    expect(loginAccountOf(await lookupAddress("tech-planning+dept-a@kepc.org"))?.accountId).toBe("dept-a");
  });

  it("own primary address: no alias is made; another account's primary is taken", async () => {
    const own = await reserve("dept-a", "tech-planning+dept-a@kepc.org", "req-1");
    expect(own).toMatchObject({ ok: true, sameAsPrimary: true, reservationId: null });
    expect((await user("dept-a")).pendingLoginAlias ?? null).toBeNull();
    const other = await reserve("dept-a", "tech-planning+dept-b@kepc.org", "req-1");
    expect(other).toMatchObject({ ok: false, reason: "taken", conflict: { accountId: "dept-b", kind: "primary", state: "active" } });
    expect(await reserve("dept-a", "bad", "req-1")).toEqual({ ok: false, reason: "invalid_address" });
  });

  it("stale aliases (holder round changed / broken back-reference) count as free and are overwritten", async () => {
    const r = await reserve("dept-a", NORM, "req-1");
    // A reset bumped holderRound without releasing (simulated): the alias is stale.
    await db.doc("users/dept-a").update({ holderRound: 2 });
    let l = await lookupAddress(NORM);
    expect(l).toMatchObject({ owner: null, stale: true });
    const b = await reserve("dept-b", NORM, "req-b");
    expect(b).toMatchObject({ ok: true });
    expect((await loginIdRef(NORM).get()).data()).toMatchObject({ accountId: "dept-b", state: "pending" });
    expect((b as any).reservationId).not.toBe((r as any).reservationId);

    // Broken back-reference on an active alias: users.loginAlias points at another reservation id.
    await activate("dept-b", (b as any).reservationId);
    await db.doc("users/dept-b").update({ "loginAlias.reservationId": "other" });
    l = await lookupAddress(NORM);
    expect(l).toMatchObject({ owner: null, stale: true });
    expect(loginAccountOf(l)).toBeNull();
  });

  it("an active alias of a non-active account does not log in but still holds the address", async () => {
    const r = await reserve("dept-a", NORM, "req-1");
    await activate("dept-a", (r as any).reservationId);
    await db.doc("users/dept-a").update({ status: "disabled" });
    const l = await lookupAddress(NORM);
    expect(l?.owner?.accountId).toBe("dept-a");
    expect(loginAccountOf(l)).toBeNull();
  });

  it("release by exact reservationId only: never a newer reservation, never a primary", async () => {
    const r1 = await reserve("dept-a", NORM, "req-1");
    // Release (e.g. rejection) clears both sides.
    await db.runTransaction(async (tx) => (await prepareReleaseAliasTx(tx, { accountId: "dept-a", keyHash: loginIdKey(NORM), reservationId: (r1 as any).reservationId })).apply());
    expect((await loginIdRef(NORM).get()).exists).toBe(false);
    expect((await user("dept-a")).pendingLoginAlias).toBeNull();

    // dept-b takes the address; a late second cleanup of dept-a's old reservation must not touch it.
    const r2 = await reserve("dept-b", NORM, "req-b");
    const late = await db.runTransaction(async (tx) => {
      const x = await prepareReleaseAliasTx(tx, { accountId: "dept-a", keyHash: loginIdKey(NORM), reservationId: (r1 as any).reservationId });
      x.apply();
      return x;
    });
    expect(late.slotReleased).toBe(false);
    expect((await loginIdRef(NORM).get()).data()).toMatchObject({ accountId: "dept-b", reservationId: (r2 as any).reservationId });

    // A primary slot is never released through the alias path.
    const primaryKey = loginIdKey("tech-planning+dept-a@kepc.org");
    const p = await db.runTransaction(async (tx) => {
      const x = await prepareReleaseAliasTx(tx, { accountId: "dept-a", keyHash: primaryKey, reservationId: "anything" });
      x.apply();
      return x;
    });
    expect(p.slotReleased).toBe(false);
    expect((await loginIdRef("tech-planning+dept-a@kepc.org").get()).exists).toBe(true);
  });

  it("release all (reset): active and pending aliases go, primary stays; login by alias stops at once", async () => {
    const r = await reserve("dept-a", NORM, "req-1");
    await activate("dept-a", (r as any).reservationId);
    await db.runTransaction(async (tx) => {
      const x = await prepareReleaseAllAliasesTx(tx, "dept-a");
      expect(x.slotReleased).toBe(true);
      x.apply();
      tx.update(db.doc("users/dept-a"), { status: "resetting" });
    });
    expect((await loginIdRef(NORM).get()).exists).toBe(false);
    expect((await user("dept-a")).loginAlias).toBeNull();
    expect(loginAccountOf(await lookupAddress(NORM))).toBeNull();
    expect((await loginIdRef("tech-planning+dept-a@kepc.org").get()).exists).toBe(true);
  });

  it("re-reserving a different address for the same account releases its previous pending reservation", async () => {
    await reserve("dept-a", "first@example.com", "req-1");
    await db.doc("users/dept-a").update({ status: "unregistered" });
    const r = await reserve("dept-a", "second@example.com", "req-2");
    expect(r.ok).toBe(true);
    expect((await loginIdRef("first@example.com").get()).exists).toBe(false);
    expect((await user("dept-a")).pendingLoginAlias).toMatchObject({ email: "second@example.com", requestId: "req-2" });
  });

  it("concurrent reservations of one address for two accounts: exactly one wins", async () => {
    const rs = await Promise.allSettled([reserve("dept-a", NORM, "req-a"), reserve("dept-b", NORM, "req-b")]);
    const oks = rs.filter((x) => x.status === "fulfilled" && (x.value as any).ok);
    expect(oks.length).toBe(1);
    const holder = (await loginIdRef(NORM).get()).get("accountId");
    expect((await user(holder)).pendingLoginAlias?.email).toBe(NORM);
  });

  it("holder's own change: old reservation removed, new one active with changedAt; conflicts refused", async () => {
    await seedActiveAccount("chair-x", "chair", "10");
    await reserveLoginId("chair-x");
    const set1 = await db.runTransaction(async (tx) => {
      const r = await prepareSetActiveAliasTx(tx, { accountId: "chair-x", address: "a1@example.com" });
      if (r.ok) r.apply();
      return r;
    });
    expect(set1.ok).toBe(true);
    const u1 = await user("chair-x");
    expect(u1.loginAlias.changedAt).not.toBeNull();
    const set2 = await db.runTransaction(async (tx) => {
      const r = await prepareSetActiveAliasTx(tx, { accountId: "chair-x", address: "a2@example.com" });
      if (r.ok) r.apply();
      return r;
    });
    expect(set2.ok).toBe(true);
    expect((await loginIdRef("a1@example.com").get()).exists).toBe(false);
    expect(loginAccountOf(await lookupAddress("a2@example.com"))?.accountId).toBe("chair-x");
    const same = await db.runTransaction((tx) => prepareSetActiveAliasTx(tx, { accountId: "chair-x", address: "a2@example.com" }));
    expect(same).toMatchObject({ ok: false, reason: "unchanged" });
    const prim = await db.runTransaction((tx) => prepareSetActiveAliasTx(tx, { accountId: "chair-x", address: "tech-planning+dept-a@kepc.org" }));
    expect(prim).toMatchObject({ ok: false, reason: "taken", conflict: { accountId: "dept-a", kind: "primary" } });
  });

  it("readReservationTx (login id change) treats a valid alias as held, so a primary cannot take it", async () => {
    const r = await reserve("dept-a", NORM, "req-1");
    await activate("dept-a", (r as any).reservationId);
    const st = await db.runTransaction((tx) => readReservationTx(tx, NORM));
    expect(st.holder?.accountId).toBe("dept-a");
    const lt = await db.runTransaction((tx) => lookupAddressTx(tx, NORM));
    expect(lt?.owner?.kind).toBe("alias");
  });
});
