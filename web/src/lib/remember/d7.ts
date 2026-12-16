// 9.10.2 D7: own password change and its completion check. The tab marker (sessionStorage, with the recovery
// secret) keeps the tab on the change / completion screen for 15 minutes even when the SDK dropped the old uid;
// the shared marker (localStorage, no secrets) tells other tabs not to log out on password_changed meanwhile.
import { call } from "../api";
import { carriedLastDay, carriedLastDayUsable } from "./dates";
import { commitLogin, preparedSignIn } from "./staffAuthOps";
import { randomB64, readAuthRecord, sdkPersistence, sha256Hex, withAuthLock } from "./authSync";
import { dropUid, holdingRecord, readRecords, updateRecords } from "./records";
import type { Persistence } from "./reconcile";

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
  /** The login id to look up the new uid's login address, and the persistence of the new login. */
  loginId: string | null;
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
    lastDay, loginId: o.loginId, persistence, until: Date.now() + MARKER_MS,
  };
  sessionStorage.setItem(TAB_KEY, JSON.stringify(marker));
  localStorage.setItem(SHARED_KEY, JSON.stringify({ uid: o.uid, until: marker.until }));
  return { recoveryHash: await sha256Hex(marker.recoverySecret), marker };
}

export function setD7OpId(opId: string) {
  const m = readD7();
  if (m) sessionStorage.setItem(TAB_KEY, JSON.stringify({ ...m, opId }));
}

export type RecoveryState = "done" | "open" | "aborted" | "unknown";

/** getCredentialOpResult with the recovery secret (no login needed). */
export async function checkD7(m: D7Marker): Promise<RecoveryState> {
  const r = await call<{ state: RecoveryState }>("getCredentialOpResult", m.opId
    ? { opId: m.opId, recoverySecret: m.recoverySecret }
    : { accountId: m.accountId, requestId: m.requestId, recoverySecret: m.recoverySecret });
  return r.state;
}

/**
 * Done: log in as the new uid with the new password on a prepared auth and move it in (same persistence). If
 * another tab already moved the same new uid in, accept that. The old uid's records go. Returns the last day to
 * register again (null when there is none or it is not at least tomorrow any more).
 */
export async function finishD7(m: D7Marker, newPassword: string): Promise<{ lastDay: string | null; expired: boolean }> {
  if (!m.loginId) throw new Error("no_login_id");
  const stage = await call<{ stage: string; email?: string }>("getLoginStage", { loginId: m.loginId });
  if (stage.stage !== "password" || !stage.email) throw new Error("no_login");
  const r = await preparedSignIn(stage.email, newPassword);
  if (r.kind !== "user") {
    await r.session.prepared.dispose();
    throw new Error("totp_required");
  }
  await commitLogin(r.session, r.user, m.persistence, "password_login");
  await withAuthLock(() => updateRecords((all) => dropUid(all, m.uid)));
  clearD7();
  if (!m.lastDay) return { lastDay: null, expired: false };
  return carriedLastDayUsable(m.lastDay) ? { lastDay: m.lastDay, expired: false } : { lastDay: null, expired: true };
}
