// 9.10.2 D7: own password change and its completion check. The tab marker (sessionStorage, with the recovery
// secret) keeps the tab on the change / completion screen for 15 minutes even when the SDK dropped the old uid;
// the shared marker (localStorage, no secrets) tells other tabs not to log out on password_changed meanwhile.
import { LOGIN_EMAIL_DOMAIN } from "@shared/constants";
import { call } from "../api";
import { carriedLastDay, carriedLastDayUsable } from "./dates";
import { commitLogin, currentLineage, preparedSignIn } from "./staffAuthOps";
import { randomB64, readAuthRecord, sdkPersistence, sha256Hex, withAuthLock } from "./authSync";
import { dropUid, holdingRecord, readRecords, updateRecords } from "./records";
import type { Lineage, Persistence } from "./reconcile";

const TAB_KEY = "epcD7";
const SHARED_KEY = "epcD7Shared";
const MARKER_MS = 15 * 60_000;

export interface D7Marker {
  uid: string;
  accountId: string;
  requestId: string;
  opId: string | null;
  recoverySecret: string;
  lastDay: string | null;
  /** The login id typed on the login screen: only the fallback to look up the new uid's address (null when unknown). */
  loginId: string | null;
  /**
   * The new uid's Auth address from the server (changePassword's done answer, or the recovery lookup's done result).
   * Must-change logins have no login id on this screen, so this is what the new uid login uses (optional: markers
   * written before this field existed).
   */
  loginEmail?: string | null;
  persistence: Persistence;
  until: number;
}

export function readD7(): D7Marker | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(TAB_KEY) ?? "null") as D7Marker | null;
    return v && v.until > Date.now() ? v : null;
  } catch {
    return null;
  }
}

export const d7TabMarkerValid = () => !!readD7();

export function d7MarkerValidFor(uid: string): boolean {
  try {
    const v = JSON.parse(localStorage.getItem(SHARED_KEY) ?? "null") as { uid: string; until: number } | null;
    return !!v && v.uid === uid && v.until > Date.now();
  } catch {
    return false;
  }
}

export function clearD7() {
  sessionStorage.removeItem(TAB_KEY);
  localStorage.removeItem(SHARED_KEY);
}

/**
 * Before the change starts: a recovery secret (its hash goes to the server), the markers, and the last day to keep
 * (the server expiry's Pacific date minus one, only for a device-stored login with an active record).
 * `carried` = the must-change screen's checkbox/date handed over from the login screen.
 */
export async function beginD7(o: { uid: string; accountId: string; requestId: string; loginId: string | null; carried?: { lastDay: string | null; persistence: Persistence } }): Promise<{ recoveryHash: string; marker: D7Marker }> {
  const existing = readD7();
  if (existing && existing.uid === o.uid && existing.requestId === o.requestId) {
    return { recoveryHash: await sha256Hex(existing.recoverySecret), marker: existing };
  }
  const persistence = o.carried?.persistence ?? readAuthRecord()?.persistence ?? sdkPersistence();
  let lastDay: string | null = null;
  if (o.carried) lastDay = o.carried.lastDay;
  else if (persistence === "local") {
    const r = holdingRecord(readRecords(), o.uid);
    if (r?.state === "active") lastDay = carriedLastDay(r.expiresAt);
  }
  const marker: D7Marker = {
    uid: o.uid, accountId: o.accountId, requestId: o.requestId, opId: null, recoverySecret: randomB64(32),
    lastDay, loginId: o.loginId, loginEmail: null, persistence, until: Date.now() + MARKER_MS,
  };
  sessionStorage.setItem(TAB_KEY, JSON.stringify(marker));
  localStorage.setItem(SHARED_KEY, JSON.stringify({ uid: o.uid, until: marker.until }));
  return { recoveryHash: await sha256Hex(marker.recoverySecret), marker };
}

/** A server-given login address we accept (the internal `<uid>@domain` shape; anything else is ignored). */
export const usableLoginEmail = (v: unknown): string | null =>
  typeof v === "string" && v.endsWith(`@${LOGIN_EMAIL_DOMAIN}`) && /^[A-Za-z0-9_-]{1,128}@/.test(v) ? v : null;

/** After the start call: the op id, and the new uid's address when the answer was `done`. */
export function setD7OpId(opId: string, loginEmail?: string | null) {
  const m = readD7();
  if (!m) return;
  const email = usableLoginEmail(loginEmail) ?? m.loginEmail ?? null;
  sessionStorage.setItem(TAB_KEY, JSON.stringify({ ...m, opId, loginEmail: email }));
}

export type RecoveryState = "done" | "open" | "aborted" | "unknown";

/**
 * getCredentialOpResult with the recovery secret (no login needed). A `done` result carries the new uid's address;
 * it is kept in the tab marker so the new uid login works after a reload without the login id.
 */
export async function checkD7(m: D7Marker): Promise<RecoveryState> {
  const r = await call<{ state: RecoveryState; loginEmail?: string }>("getCredentialOpResult", m.opId
    ? { opId: m.opId, recoverySecret: m.recoverySecret }
    : { accountId: m.accountId, requestId: m.requestId, recoverySecret: m.recoverySecret });
  const email = r.state === "done" ? usableLoginEmail(r.loginEmail) : null;
  if (email) {
    const cur = readD7();
    if (cur && cur.requestId === m.requestId) sessionStorage.setItem(TAB_KEY, JSON.stringify({ ...cur, loginEmail: email }));
  }
  return r.state;
}

/**
 * The new uid's address: the server-given one (marker, or the marker as rewritten by checkD7), else the login id's
 * lookup (getLoginStage), else null.
 */
export async function d7LoginEmail(m: D7Marker): Promise<string | null> {
  const given = usableLoginEmail(m.loginEmail) ?? (() => {
    const cur = readD7();
    return cur && cur.requestId === m.requestId ? usableLoginEmail(cur.loginEmail) : null;
  })();
  if (given) return given;
  if (!m.loginId) return null;
  const stage = await call<{ stage: string; email?: string }>("getLoginStage", { loginId: m.loginId });
  return stage.stage === "password" && stage.email ? stage.email : null;
}

/**
 * Done: log in as the new uid with the new password on a prepared auth and move it in (same persistence). If
 * another tab already moved the same new uid in, accept that. The old uid's records go. Returns the last day to
 * register again (null when there is none or it is not at least tomorrow any more).
 */
export async function finishD7(m: D7Marker, newPassword: string, onMoved?: (l: Lineage) => void): Promise<{ lastDay: string | null; expired: boolean }> {
  const email = await d7LoginEmail(m);
  if (!email) throw new Error("no_login");
  const r = await preparedSignIn(email, newPassword);
  if (r.kind !== "user") {
    await r.session.prepared.dispose();
    throw new Error("totp_required");
  }
  await commitLogin(r.session, r.user, m.persistence, "password_login");
  // The new uid's login this flow moved in (or accepted from another tab): a later failure may end only this one.
  const moved = currentLineage();
  if (moved && moved.uid === r.user.uid) onMoved?.(moved);
  await withAuthLock(() => updateRecords((all) => dropUid(all, m.uid)));
  clearD7();
  if (!m.lastDay) return { lastDay: null, expired: false };
  return carriedLastDayUsable(m.lastDay) ? { lastDay: m.lastDay, expired: false } : { lastDay: null, expired: true };
}
