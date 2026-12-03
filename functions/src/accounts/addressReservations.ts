// Address reservations for login ids AND login aliases (personal email login) (design 9.14.7, 9.14.9, 9.14.10 E).
//
// One slot per address: loginIds/{sha256(normalizeLoginId(address))}. The primary login id (kind "primary") and a
// personal email (kind "alias", state "pending" while a registration request is open, "active" once registered)
// share it, so an address belongs to at most one account. Shapes: loginIds.ts LoginIdReservation, model.ts
// LoginAlias / PendingLoginAlias.
//
// Validity (reservationHeldBy in loginIds.ts) is checked two ways on every read: the account named by the slot must
// point back at it (primary: users.loginId; alias: users.loginAlias / users.pendingLoginAlias with the same
// reservationId and holderRound). A slot that fails the check is STALE and the address counts as free; the next
// reservation of that address overwrites it in the same transaction.
//
// Transaction contract: Firestore transactions need every read before the first write. Each `prepare…Tx` below only
// READS and returns an `apply()` that only WRITES. Call all prepares (and your own reads) first, then your writes and
// the apply()s. apply() may tx.update users/{accountId}; that merges fine with the caller's own update of the same doc.
//
// Release is by exact reservationId only: a late cleanup never touches a newer reservation of the same address (made
// by this or another account in the meantime) and never touches a primary reservation.
import { randomUUID } from "node:crypto";
import type { Transaction } from "firebase-admin/firestore";
import type { AccountStatus, AccountType } from "../shared/constants";
import { db, FieldValue } from "../lib/firebase";
import { getUserTx, userRef, type UserDoc } from "./model";
import { loginIdKey, normalizeLoginId, reservationHeldBy, reservationKind, reservationState, type LoginIdReservation } from "./loginIds";

export const loginIdDocRef = (key: string) => db.doc(`loginIds/${key}`);

/** Who validly holds an address. */
export interface AddressOwner {
  accountId: string;
  kind: "primary" | "alias";
  /** primary is always "active". */
  state: "active" | "pending";
  /** alias: the reservation; primary: its reservationId when the doc has one (docs before 1.19 do not). */
  reservationId: string | null;
  /** alias only. */
  holderRound: number | null;
  /** pending alias only. */
  requestId: string | null;
  /** The owning account doc (read in the same transaction / read). */
  user: UserDoc;
}

export interface AddressLookup {
  /** normalizeLoginId(address). */
  normalized: string;
  /** loginIds doc id. */
  key: string;
  /** The raw slot doc (may be stale). */
  reservation: LoginIdReservation | null;
  /** Valid owner, or null when the slot is empty or stale. */
  owner: AddressOwner | null;
  /** A doc exists but fails the two-way check (free; overwritten by the next reservation). */
  stale: boolean;
}

/** Public facts about a conflicting owner (9.14.9: committee/department/position/state only, never holder data). */
export interface AddressConflict {
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  accountStatus: AccountStatus;
  kind: "primary" | "alias";
  state: "active" | "pending";
}

function ownerOf(r: LoginIdReservation | null, u: UserDoc | null, normalized: string, key: string): AddressOwner | null {
  if (!r || !u || !reservationHeldBy(r, u, normalized, key)) return null;
  const kind = reservationKind(r);
  return {
    accountId: u.accountId,
    kind,
    state: reservationState(r),
    reservationId: r.reservationId ?? null,
    holderRound: kind === "alias" ? (r.holderRound ?? null) : null,
    requestId: kind === "alias" ? (r.requestId ?? null) : null,
    user: u,
  };
}

function lookupFrom(normalized: string, key: string, r: LoginIdReservation | null, u: UserDoc | null): AddressLookup {
  const owner = ownerOf(r, u, normalized, key);
  return { normalized, key, reservation: r, owner, stale: !!r && !owner };
}

/**
 * (a) Look up an address (primary id or alias) in a transaction. Reads only (slot + owning account).
 * Returns null when `address` is not a valid address (normalizeLoginId).
 */
export async function lookupAddressTx(tx: Transaction, address: string): Promise<AddressLookup | null> {
  const normalized = normalizeLoginId(address);
  if (!normalized) return null;
  const key = loginIdKey(normalized);
  const r = ((await tx.get(loginIdDocRef(key))).data() as LoginIdReservation | undefined) ?? null;
  const u = r?.accountId ? await getUserTx(tx, r.accountId) : null;
  return lookupFrom(normalized, key, r, u);
}

/** (a) Same lookup outside a transaction (login stage / login email / self reset request). */
export async function lookupAddress(address: string): Promise<AddressLookup | null> {
  const normalized = normalizeLoginId(address);
  if (!normalized) return null;
  const key = loginIdKey(normalized);
  const r = ((await loginIdDocRef(key).get()).data() as LoginIdReservation | undefined) ?? null;
  const u = r?.accountId ? (((await userRef(r.accountId).get()).data() as UserDoc | undefined) ?? null) : null;
  return lookupFrom(normalized, key, r, u);
}

/**
 * The account a LOGIN with this address goes to (9.14.7 로그인 처리), or null (= answer like an unknown id):
 *   primary -> the account (caller still checks status/authUid as today);
 *   alias   -> only an ACTIVE alias of an ACTIVE account (holder round already matched by the lookup).
 * A pending alias never logs in, and an alias never opens the registration stage (getLoginStage: use `kind`).
 */
export function loginAccountOf(l: AddressLookup | null): UserDoc | null {
  const o = l?.owner;
  if (!o) return null;
  if (o.kind === "primary") return o.user;
  return o.state === "active" && o.user.status === "active" ? o.user : null;
}

export function conflictOf(o: AddressOwner): AddressConflict {
  const u = o.user;
  return { accountId: u.accountId, accountType: u.accountType, scopeCode: u.scopeCode, label: u.label, accountStatus: u.status, kind: o.kind, state: o.state };
}

// ---------- (b) reserve a pending alias for a registration request ----------

export type ReserveAliasResult =
  /** Reserved (or already reserved for this request: same reservationId, apply() is a no-op then). */
  | { ok: true; sameAsPrimary: false; reservationId: string; keyHash: string; email: string; apply: () => void }
  /** The address is this account's own primary login id: no alias is made (9.14.7). apply() is a no-op. */
  | { ok: true; sameAsPrimary: true; reservationId: null; keyHash: string; email: string; apply: () => void }
  | { ok: false; reason: "invalid_address" }
  /** Another account (or this account's other open use) validly holds the address. */
  | { ok: false; reason: "taken"; conflict: AddressConflict }
  | { ok: false; reason: "account_missing" | "holder_round_changed" };

/**
 * Reads for reserving `address` as a PENDING alias of `accountId` for registration request `requestId` (9.14.7, 9.14.9
 * "submitRegistration 예약 트랜잭션에서 다시 검사"). Conflicts: any valid owner other than this account; a valid pending
 * alias of this account for a DIFFERENT request also counts as taken. Stale slot docs are overwritten.
 * If the account already has a pendingLoginAlias for another address, apply() releases it (exact reservationId).
 * `expectHolderRound` (optional): refuse if the account's holderRound changed (e.g. a reset raced the request).
 * apply() writes the slot and users.pendingLoginAlias; it does NOT change the account status (caller does).
 */
export async function prepareReserveAliasTx(
  tx: Transaction,
  p: { accountId: string; address: string; requestId: string; expectHolderRound?: number },
): Promise<ReserveAliasResult> {
  const normalized = normalizeLoginId(p.address);
  if (!normalized) return { ok: false, reason: "invalid_address" };
  const u = await getUserTx(tx, p.accountId);
  if (!u) return { ok: false, reason: "account_missing" };
  if (p.expectHolderRound !== undefined && u.holderRound !== p.expectHolderRound) return { ok: false, reason: "holder_round_changed" };
  const l = (await lookupAddressTx(tx, normalized))!;
  const old = u.pendingLoginAlias && u.pendingLoginAlias.keyHash !== l.key ? await readSlotTx(tx, u.pendingLoginAlias.keyHash) : null;
  const o = l.owner;
  const noop = () => undefined;
  if (o && o.accountId === p.accountId) {
    if (o.kind === "primary") return { ok: true, sameAsPrimary: true, reservationId: null, keyHash: l.key, email: normalized, apply: noop };
    if (o.state === "pending" && o.requestId === p.requestId) {
      return { ok: true, sameAsPrimary: false, reservationId: o.reservationId!, keyHash: l.key, email: normalized, apply: noop };
    }
    return { ok: false, reason: "taken", conflict: conflictOf(o) };
  }
  if (o) return { ok: false, reason: "taken", conflict: conflictOf(o) };
  const reservationId = randomUUID();
  return {
    ok: true,
    sameAsPrimary: false,
    reservationId,
    keyHash: l.key,
    email: normalized,
    apply() {
      if (old && u.pendingLoginAlias) releaseSlotIfSame(tx, u.pendingLoginAlias.keyHash, old, u.pendingLoginAlias.reservationId);
      tx.set(loginIdDocRef(l.key), {
        accountId: p.accountId,
        email: normalized,
        kind: "alias",
        state: "pending",
        holderRound: u.holderRound,
        requestId: p.requestId,
        reservationId,
        createdAt: FieldValue.serverTimestamp(),
      } satisfies LoginIdReservation);
      tx.update(userRef(p.accountId), {
        pendingLoginAlias: { email: normalized, keyHash: l.key, reservationId, requestId: p.requestId, holderRound: u.holderRound, reservedAt: FieldValue.serverTimestamp() },
      });
    },
  };
}

// ---------- (b') set an active alias directly (holder changes their own alias, 9.14.7 본인이 바꿀 때) ----------

export type SetActiveAliasResult =
  | { ok: true; reservationId: string; keyHash: string; email: string; apply: () => void }
  | { ok: false; reason: "invalid_address" | "account_missing" | "account_not_active" | "same_as_primary" | "unchanged" }
  | { ok: false; reason: "taken"; conflict: AddressConflict };

/**
 * Reads for replacing the ACTIVE alias of an active account with `address` in one transaction (old reservation deleted
 * by exact reservationId, new one created active, users.loginAlias replaced with changedAt = now). For the holder's own
 * change after the new address's code was verified. Same conflict rules as prepareReserveAliasTx.
 */
export async function prepareSetActiveAliasTx(tx: Transaction, p: { accountId: string; address: string }): Promise<SetActiveAliasResult> {
  const normalized = normalizeLoginId(p.address);
  if (!normalized) return { ok: false, reason: "invalid_address" };
  const u = await getUserTx(tx, p.accountId);
  if (!u) return { ok: false, reason: "account_missing" };
  if (u.status !== "active") return { ok: false, reason: "account_not_active" };
  const l = (await lookupAddressTx(tx, normalized))!;
  const o = l.owner;
  if (o && o.accountId === p.accountId) {
    if (o.kind === "primary") return { ok: false, reason: "same_as_primary" };
    if (o.state === "active") return { ok: false, reason: "unchanged" };
    return { ok: false, reason: "taken", conflict: conflictOf(o) };
  }
  if (o) return { ok: false, reason: "taken", conflict: conflictOf(o) };
  const prev = u.loginAlias ?? null;
  const prevSlot = prev ? await readSlotTx(tx, prev.keyHash) : null;
  const reservationId = randomUUID();
  return {
    ok: true,
    reservationId,
    keyHash: l.key,
    email: normalized,
    apply() {
      if (prev) releaseSlotIfSame(tx, prev.keyHash, prevSlot, prev.reservationId);
      tx.set(loginIdDocRef(l.key), {
        accountId: p.accountId,
        email: normalized,
        kind: "alias",
        state: "active",
        holderRound: u.holderRound,
        requestId: null,
        reservationId,
        createdAt: FieldValue.serverTimestamp(),
      } satisfies LoginIdReservation);
      const now = FieldValue.serverTimestamp();
      tx.update(userRef(p.accountId), {
        loginAlias: { email: normalized, keyHash: l.key, reservationId, holderRound: u.holderRound, setAt: now, changedAt: now },
      });
    },
  };
}

// ---------- (c) activate exactly one pending reservation ----------

export type ActivateAliasResult =
  | { ok: true; email: string; keyHash: string; reservationId: string; apply: () => void }
  | { ok: false; reason: "account_missing" | "no_pending" | "reservation_mismatch" | "reservation_missing" };

/**
 * Reads for turning the account's pending alias with EXACTLY `reservationId` into its active login alias (9.14.7:
 * "등록 완료는 주소를 새로 찾지 않는다"). Checks: users.pendingLoginAlias.reservationId === reservationId (and requestId
 * when given), the slot doc is that same alias reservation (accountId, reservationId, pending) and its holderRound is the
 * account's current one. The account status is NOT checked (the completion tx changes it). Any existing active alias
 * of the account is released (exact reservationId). apply(): slot -> active; users.loginAlias = {..., changedAt: null};
 * users.pendingLoginAlias = null.
 */
export async function prepareActivateAliasTx(
  tx: Transaction,
  p: { accountId: string; reservationId: string; requestId?: string },
): Promise<ActivateAliasResult> {
  const u = await getUserTx(tx, p.accountId);
  if (!u) return { ok: false, reason: "account_missing" };
  const pend = u.pendingLoginAlias;
  if (!pend) return { ok: false, reason: "no_pending" };
  if (pend.reservationId !== p.reservationId || (p.requestId !== undefined && pend.requestId !== p.requestId)) return { ok: false, reason: "reservation_mismatch" };
  const r = await readSlotTx(tx, pend.keyHash);
  if (!r) return { ok: false, reason: "reservation_missing" };
  if (
    r.accountId !== p.accountId ||
    reservationKind(r) !== "alias" ||
    reservationState(r) !== "pending" ||
    r.reservationId !== p.reservationId ||
    r.holderRound !== u.holderRound ||
    pend.holderRound !== u.holderRound
  ) {
    return { ok: false, reason: "reservation_mismatch" };
  }
  const prev = u.loginAlias ?? null;
  const prevSlot = prev && prev.keyHash !== pend.keyHash ? await readSlotTx(tx, prev.keyHash) : null;
  return {
    ok: true,
    email: pend.email,
    keyHash: pend.keyHash,
    reservationId: pend.reservationId,
    apply() {
      if (prev && prev.keyHash !== pend.keyHash) releaseSlotIfSame(tx, prev.keyHash, prevSlot, prev.reservationId);
      tx.update(loginIdDocRef(pend.keyHash), { state: "active", requestId: null, activatedAt: FieldValue.serverTimestamp() });
      tx.update(userRef(p.accountId), {
        loginAlias: { email: pend.email, keyHash: pend.keyHash, reservationId: pend.reservationId, holderRound: u.holderRound, setAt: FieldValue.serverTimestamp(), changedAt: null },
        pendingLoginAlias: null,
      });
    },
  };
}

// ---------- (d) release by exact reservationId ----------

export interface ReleaseResult {
  /** The slot doc was this alias reservation and is deleted by apply(). */
  slotReleased: boolean;
  /** users.loginAlias / users.pendingLoginAlias pointed at this reservation and are cleared by apply(). */
  userCleared: { active: boolean; pending: boolean };
  apply: () => void;
}

async function readSlotTx(tx: Transaction, key: string): Promise<LoginIdReservation | null> {
  return ((await tx.get(loginIdDocRef(key))).data() as LoginIdReservation | undefined) ?? null;
}

/** Write: delete slot `key` only if `r` (read in this tx) is an ALIAS reservation with exactly `reservationId`. */
function releaseSlotIfSame(tx: Transaction, key: string, r: LoginIdReservation | null, reservationId: string): boolean {
  if (!r || reservationKind(r) !== "alias" || !reservationId || r.reservationId !== reservationId) return false;
  tx.delete(loginIdDocRef(key));
  return true;
}

/**
 * Reads for releasing ONE alias reservation by exact identity (rejection, request expiry, admin removal, holder
 * removal). Deletes loginIds/{keyHash} only if it is an alias with this reservationId (never a primary, never a newer
 * reservation of the same address) and clears users.loginAlias / users.pendingLoginAlias of `accountId` only if they
 * carry this reservationId. Safe to run late or twice.
 */
export async function prepareReleaseAliasTx(tx: Transaction, p: { accountId: string; keyHash: string; reservationId: string }): Promise<ReleaseResult> {
  const r = await readSlotTx(tx, p.keyHash);
  const u = await getUserTx(tx, p.accountId);
  const slotMatches = !!r && reservationKind(r) === "alias" && r.reservationId === p.reservationId && r.accountId === p.accountId;
  const active = !!u?.loginAlias && u.loginAlias.reservationId === p.reservationId;
  const pending = !!u?.pendingLoginAlias && u.pendingLoginAlias.reservationId === p.reservationId;
  return {
    slotReleased: slotMatches,
    userCleared: { active, pending },
    apply() {
      if (slotMatches) releaseSlotIfSame(tx, p.keyHash, r, p.reservationId);
      if (u && (active || pending)) tx.update(userRef(p.accountId), { ...(active ? { loginAlias: null } : {}), ...(pending ? { pendingLoginAlias: null } : {}) });
    },
  };
}

/**
 * Reads for releasing EVERY alias the account currently references (active and pending), each by its own exact
 * reservationId. For reset step 1, quarantine, disable, close (9.14.7 끝나는 경우, 9.14.10 C). The primary login id
 * is untouched. Pass `user` if you already read it in this transaction (avoids a second read); otherwise it is read here.
 */
export async function prepareReleaseAllAliasesTx(tx: Transaction, accountId: string, user?: UserDoc | null): Promise<ReleaseResult> {
  const u = user === undefined ? await getUserTx(tx, accountId) : user;
  const a = u?.loginAlias ?? null;
  const p = u?.pendingLoginAlias ?? null;
  const ra = a ? await readSlotTx(tx, a.keyHash) : null;
  const rp = p ? (a && p.keyHash === a.keyHash ? ra : await readSlotTx(tx, p.keyHash)) : null;
  const aMatch = !!a && !!ra && reservationKind(ra) === "alias" && ra.reservationId === a.reservationId;
  const pMatch = !!p && !!rp && reservationKind(rp) === "alias" && rp.reservationId === p.reservationId;
  return {
    slotReleased: aMatch || pMatch,
    userCleared: { active: !!a, pending: !!p },
    apply() {
      if (a) releaseSlotIfSame(tx, a.keyHash, ra, a.reservationId);
      if (p && !(a && p.keyHash === a.keyHash && aMatch)) releaseSlotIfSame(tx, p.keyHash, rp, p.reservationId);
      if (u && (a || p)) tx.update(userRef(accountId), { loginAlias: null, pendingLoginAlias: null });
    },
  };
}

/**
 * Login-alias facts for the holder / admin screens: the alias when it is currently valid (slot two-way check), else
 * null. Outside a transaction.
 */
export async function validLoginAlias(u: UserDoc): Promise<UserDoc["loginAlias"] | null> {
  const a = u.loginAlias;
  if (!a) return null;
  const r = ((await loginIdDocRef(a.keyHash).get()).data() as LoginIdReservation | undefined) ?? null;
  return reservationHeldBy(r, u, a.email, a.keyHash) && reservationState(r!) === "active" ? a : null;
}
