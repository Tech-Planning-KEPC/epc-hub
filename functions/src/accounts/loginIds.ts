// Login ids (design 2.2, 5.4, 5.9 loginIds, 9.2 운영 차단, 9.13, 9.14.4): ONE normalization function for create, change,
// migration and lookup; loginIds/{sha256(normalized)} reservations checked two ways; the
// registration policy (settings/registration) and the mailbox handover record.
import type { DocumentReference, Transaction } from "firebase-admin/firestore";
import { defaultLoginIdFor, LOGIN_ID_TEMP_DOMAIN, LOGIN_ID_TEMP_PREFIX, REGISTRATION_MODES, type RegistrationMode } from "../shared/constants";
import { db, FieldValue } from "../lib/firebase";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "../lib/links";
import { userRef, type UserDoc } from "./model";

/** @deprecated 9.14.4 removed the initial login; kept only so leftovers can be voided and old mails cancelled. */
export const initialChallengeRef = (id: string) => db.doc(`initialLoginChallenges/${id}`);
export const loginEmailCheckRef = (id: string) => db.doc(`loginEmailChecks/${id}`);
export const registrationPolicyRef = () => db.doc("settings/registration");

/**
 * loginIds/{sha256(normalized address)} (5.9, 9.14.10 E). One slot per address shared by the primary login id and
 * login aliases (personal email), so an address belongs to at most one account.
 *   primary: { accountId, loginId, email, kind: "primary", state: "active", reservationId }
 *            Docs written before 1.19 have only { accountId, loginId }: missing kind = primary, missing state = active.
 *   alias:   { accountId, email, kind: "alias", state: "pending" | "active", holderRound, requestId, reservationId }
 * Validity is always checked two ways against users/{accountId} (see reservationHolder below and
 * accounts/addressReservations.ts); a doc that fails the check is stale and the address counts as free.
 */
export interface LoginIdReservation {
  accountId: string;
  /** Primary only (kept for docs written before 1.19 and existing two-way checks). */
  loginId?: string;
  /** Normalized address (new docs, both kinds). */
  email?: string;
  kind?: "primary" | "alias";
  /** alias only may be "pending" (registration request). */
  state?: "active" | "pending";
  /** alias: the holder round the alias belongs to. */
  holderRound?: number | null;
  /** pending alias: the registration request it was reserved for. */
  requestId?: string | null;
  /** New value per reservation (tells a re-reservation of the same address apart from an old one). */
  reservationId?: string | null;
  createdAt?: unknown;
}

export const reservationKind = (r: Pick<LoginIdReservation, "kind">): "primary" | "alias" => (r.kind === "alias" ? "alias" : "primary");
export const reservationState = (r: Pick<LoginIdReservation, "kind" | "state">): "active" | "pending" =>
  reservationKind(r) === "alias" && r.state === "pending" ? "pending" : "active";

/**
 * Pure two-way validity of a reservation doc `r` (at key `key` of address `normalized`) against the account doc it
 * names (`u`, read in the same transaction). Returns true when `u` validly holds the address:
 *   primary: u.loginId === normalized (and r.accountId === u.accountId).
 *   alias active:  u.loginAlias = { keyHash: key, reservationId: r.reservationId, holderRound: r.holderRound } and
 *                  u.holderRound === r.holderRound.
 *   alias pending: u.pendingLoginAlias likewise (+ requestId), u.holderRound === r.holderRound and the account is
 *                  waiting for its registration (status pending_approval).
 * Account status is NOT checked for primary / active alias here (login and reset callers check `active` themselves).
 */
export function reservationHeldBy(r: LoginIdReservation | null | undefined, u: UserDoc | null | undefined, normalized: string, key = loginIdKey(normalized)): boolean {
  if (!r?.accountId || !u || u.accountId !== r.accountId) return false;
  if (reservationKind(r) === "primary") return u.loginId === normalized;
  if (!r.reservationId || typeof r.holderRound !== "number" || r.holderRound !== u.holderRound) return false;
  if (r.email && r.email !== normalized) return false;
  if (reservationState(r) === "active") {
    const a = u.loginAlias;
    return !!a && a.keyHash === key && a.reservationId === r.reservationId && a.holderRound === r.holderRound;
  }
  const p = u.pendingLoginAlias;
  return (
    !!p &&
    u.status === "pending_approval" &&
    p.keyHash === key &&
    p.reservationId === r.reservationId &&
    p.holderRound === r.holderRound &&
    (r.requestId ?? null) === p.requestId
  );
}

// ---------- normalization ----------

const LOCAL_RE = /^[a-z0-9._+-]{1,64}$/;
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * The only normalization of login ids (9.13 정규화 함수는 하나): trim + lowercase, then `local@domain` with
 * local [a-z0-9._+-]{1,64}, domain [a-z0-9.-] with at least one dot, total <= 254. Reserved `.invalid` domains
 * (internal Auth addresses) are refused. Returns null when not a valid login id.
 */
export function normalizeLoginId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 254) return null;
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@")) return null;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (!LOCAL_RE.test(local) || !DOMAIN_RE.test(domain)) return null;
  if (domain === "invalid" || domain.endsWith(".invalid")) return null;
  return s;
}

/** Reservation key: SHA-256 hex (64 chars) of the normalized id (never the address itself as a doc id). */
export const loginIdKey = (normalized: string) => sha256Hex(normalized);
export const loginIdRef = (normalized: string) => db.doc(`loginIds/${loginIdKey(normalized)}`) as DocumentReference<LoginIdReservation>;

export const defaultLoginId = (accountId: string) => defaultLoginIdFor(accountId);

const TEMP_RE = new RegExp(`^${LOGIN_ID_TEMP_PREFIX.replace(/[+.]/g, "\\$&")}[^@]*@${LOGIN_ID_TEMP_DOMAIN.replace(/\./g, "\\.")}$`);

/** Matches the fixed test format (`tech-planning+…@kepc.org`), independent of settings/app.opsEmail (9.2). */
export const isTemporaryFormat = (loginId: string | null | undefined) => !!loginId && TEMP_RE.test(loginId);

/** Temporary = recorded as temporary by the server, OR the address has the fixed test format, OR missing. */
export const isTemporaryLoginId = (u: Pick<UserDoc, "loginId" | "loginIdKind">) =>
  !u.loginId || u.loginIdKind === "temporary" || isTemporaryFormat(u.loginId);

/** Kind recorded for a newly set id. */
export const kindFor = (loginId: string): "temporary" | "assigned" => (isTemporaryFormat(loginId) ? "temporary" : "assigned");

/** Login fields of a brand-new account (create path, 9.1): default id, version 1. */
export function newLoginFields(accountId: string) {
  return {
    loginId: defaultLoginId(accountId),
    loginIdVersion: 1,
    loginIdKind: "temporary" as const,
    mailboxHandover: null,
    currentLoginEmailCheckId: null,
    currentRegistrationRequestId: null,
    loginMailRemovedVersion: null,
  };
}

/** Primary reservation doc (9.14.10 E shape; `loginId` kept for the existing two-way checks). */
export const reservationDoc = (accountId: string, loginId: string) => ({
  accountId,
  loginId,
  email: loginId,
  kind: "primary" as const,
  state: "active" as const,
  holderRound: null,
  requestId: null,
  reservationId: randomUUID(),
  createdAt: FieldValue.serverTimestamp(),
});

// ---------- lookup (two-way) ----------

/**
 * PRIMARY ids only: users/X with X.loginId === id, provided loginIds/{key(id)} says X. Otherwise null ("no such id").
 * An alias reservation never resolves here; use addressReservations.lookupAddress for primary-or-alias lookups.
 */
export async function resolveLoginId(normalized: string): Promise<UserDoc | null> {
  const r = (await loginIdRef(normalized).get()).data();
  if (!r?.accountId) return null;
  const u = (await userRef(r.accountId).get()).data() as UserDoc | undefined;
  return u && u.loginId === normalized ? u : null;
}

export interface ReservationState {
  /** Raw reservation doc (may be stale). */
  reservation: LoginIdReservation | null;
  /** Account that validly holds the id (two-way), if any. */
  holder: UserDoc | null;
}

/**
 * Transaction version: reads the reservation and (if any) the account it names. Reads only. The holder is the account
 * that validly holds the address as primary id OR as a valid (active / pending) login alias (9.14.10 E: login id
 * changes check the same slot), so a valid alias is never taken over by a primary id.
 */
export async function readReservationTx(tx: Transaction, normalized: string): Promise<ReservationState> {
  const r = (await tx.get(loginIdRef(normalized))).data() ?? null;
  if (!r?.accountId) return { reservation: r, holder: null };
  const u = ((await tx.get(userRef(r.accountId))).data() as UserDoc | undefined) ?? null;
  return { reservation: r, holder: reservationHeldBy(r, u, normalized) ? u : null };
}

/** True when `accountId` may take `normalized`: free, stale, or already reserved for itself. */
export const reservationFreeFor = (st: ReservationState, accountId: string) => !st.holder || st.holder.accountId === accountId;

/** Two-way check of the account's current id against a reservation read in the same transaction. */
export const reservationMatches = (r: LoginIdReservation | null | undefined, u: Pick<UserDoc, "accountId" | "loginId">) =>
  !!r && !!u.loginId && r.accountId === u.accountId && r.loginId === u.loginId;

// ---------- registration policy (9.2 운영 차단) ----------

/** settings/registration.mode; null (= registration stopped) when missing or unknown. */
export function policyModeOf(data: Record<string, unknown> | undefined): RegistrationMode | null {
  const m = data?.mode;
  return typeof m === "string" && (REGISTRATION_MODES as readonly string[]).includes(m) ? (m as RegistrationMode) : null;
}

export async function readPolicyTx(tx: Transaction): Promise<RegistrationMode | null> {
  return policyModeOf((await tx.get(registrationPolicyRef())).data());
}

export async function readPolicy(): Promise<RegistrationMode | null> {
  return policyModeOf((await registrationPolicyRef().get()).data());
}

/**
 * Handover is valid only for the current holder round, login id version AND the same id (9.14.4: bound to the holder
 * round and login id version; registrationGrantNo is gone, so an older handover with the same round and version carries
 * over, 9.14.10 B 이행 순서).
 */
export function handoverValid(u: Pick<UserDoc, "mailboxHandover" | "holderRound" | "loginIdVersion" | "loginId">): boolean {
  const h = u.mailboxHandover;
  return !!h && !!u.loginId && h.holderRound === u.holderRound && h.loginIdVersion === (u.loginIdVersion ?? 0) && h.loginId === u.loginId;
}

/**
 * Same policy at every stage (code issue, code verify, submit, approval, completion): null mode stops everything;
 * `enforce` refuses temporary ids and accounts without a valid mailbox handover. Returns a reason or null.
 */
export function registrationBlock(mode: RegistrationMode | null, u: UserDoc): string | null {
  if (!mode) return "registration_stopped";
  if (mode === "dev_open") return null;
  if (isTemporaryLoginId(u)) return "temporary_login_id";
  if (!handoverValid(u)) return "handover_missing";
  return null;
}

// ---------- dev migration (9.13 기존 계정 이관) ----------

export interface MigrationReport {
  filled: string[];
  restored: string[];
  unchanged: string[];
  conflicts: { accountId: string; loginId: string; heldBy: string }[];
}

/**
 * For each users doc: no loginId -> default id + reservation (+ missing counters); loginId but no valid reservation
 * -> restore it. One transaction per account; conflicts are reported and skipped; existing ids are never
 * overwritten; notify emails are not touched. Re-running gives the same result.
 */
export async function migrateLoginIds(opts: { dryRun?: boolean } = {}): Promise<MigrationReport> {
  const out: MigrationReport = { filled: [], restored: [], unchanged: [], conflicts: [] };
  const snap = await db.collection("users").select().get();
  for (const d of snap.docs) {
    const accountId = d.id;
    const r = await db.runTransaction(async (tx) => {
      const u = ((await tx.get(userRef(accountId))).data() as UserDoc | undefined) ?? null;
      if (!u) return { kind: "unchanged" as const };
      const target = u.loginId ? normalizeLoginId(u.loginId) ?? u.loginId : defaultLoginId(accountId);
      const st = await readReservationTx(tx, target);
      if (!reservationFreeFor(st, accountId)) return { kind: "conflict" as const, loginId: target, heldBy: st.holder!.accountId };
      const missingCounters = u.loginIdVersion == null || u.loginIdKind == null;
      const hasRes = st.reservation?.accountId === accountId && st.reservation.loginId === target;
      if (u.loginId && hasRes && !missingCounters) return { kind: "unchanged" as const };
      if (!opts.dryRun) {
        if (!hasRes) tx.set(loginIdRef(target), reservationDoc(accountId, target));
        if (!u.loginId) {
          tx.update(userRef(accountId), {
            loginId: target,
            loginIdVersion: u.loginIdVersion ?? 1,
            loginIdKind: "temporary",
            mailboxHandover: u.mailboxHandover ?? null,
            currentLoginEmailCheckId: u.currentLoginEmailCheckId ?? null,
          });
        } else if (missingCounters) {
          tx.update(userRef(accountId), {
            loginIdVersion: u.loginIdVersion ?? 1,
            loginIdKind: u.loginIdKind ?? kindFor(target),
          });
        }
      }
      return { kind: u.loginId ? ("restored" as const) : ("filled" as const) };
    });
    if (r.kind === "conflict") out.conflicts.push({ accountId, loginId: r.loginId, heldBy: r.heldBy });
    else out[r.kind].push(accountId);
  }
  return out;
}

// ---------- invalidation helpers (writes only; `u` read in the same transaction) ----------

/**
 * Voids the account's current login-mail check (reset, login id change) and any leftover initial-login challenge from
 * before 9.14.4 (the initial login itself is gone; scripts/migrate-registration-1-19.ts voids the rest). Returns the
 * user fields to merge into the caller's users update.
 */
export function voidLoginProofs(tx: Transaction, u: Pick<UserDoc, "currentInitialChallengeId" | "currentLoginEmailCheckId">, opts: { checks?: boolean } = {}) {
  const at = FieldValue.serverTimestamp();
  if (u.currentInitialChallengeId) tx.set(initialChallengeRef(u.currentInitialChallengeId), { status: "void", voidedAt: at }, { merge: true });
  const out: Record<string, unknown> = { currentInitialChallengeId: null };
  if (opts.checks !== false && u.currentLoginEmailCheckId) {
    tx.set(loginEmailCheckRef(u.currentLoginEmailCheckId), { status: "void", voidedAt: at }, { merge: true });
    out.currentLoginEmailCheckId = null;
  }
  return out;
}
