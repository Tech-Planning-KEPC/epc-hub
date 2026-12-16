// Staff auth changes through the prepared auth (9.10.2 용어 "준비 인증과 공유 인증"): login (with admin TOTP),
// re-auth, the D7 new-uid login, and the recorded signOut. Screens call these instead of the Firebase calls on
// staffAuth() so the shared login only changes under the lock and epcStaffAuth always follows.
import {
  getMultiFactorResolver, signInWithEmailAndPassword, TotpMultiFactorGenerator, type MultiFactorError,
  type MultiFactorResolver, type User,
} from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { staffAuth } from "../firebase";
import {
  commitPrepared, currentSeq, openPrepared, preparedStep, readAuthRecord, readLoginConfirm, readMySeq, readPending,
  sdkPersistence, signOutRecorded, withAuthLock, writeLoginConfirm, type Prepared,
} from "./authSync";
import { ownsLineage, type Lineage, type Persistence } from "./reconcile";

export interface PreparedSession {
  prepared: Prepared;
  /** epcStaffAuth.seq when this login call started (E: only still-current requests may move). */
  startSeq: number;
}

export type PreparedSignIn =
  | { kind: "user"; session: PreparedSession; user: User }
  | { kind: "mfa"; session: PreparedSession; resolver: MultiFactorResolver };

/** Email + password on a fresh prepared auth (30 s limit). Admin TOTP answers "mfa" with the resolver. */
export async function preparedSignIn(email: string, password: string): Promise<PreparedSignIn> {
  const session: PreparedSession = { prepared: openPrepared(), startSeq: currentSeq() };
  try {
    const cred = await preparedStep(session.prepared, signInWithEmailAndPassword(session.prepared.auth, email, password));
    return { kind: "user", session, user: cred.user };
  } catch (e) {
    if (e instanceof FirebaseError && e.code === "auth/multi-factor-auth-required") {
      return { kind: "mfa", session, resolver: getMultiFactorResolver(session.prepared.auth, e as MultiFactorError) };
    }
    await session.prepared.dispose();
    throw e;
  }
}

/** The TOTP step on the same prepared auth. A new start seq: this is the last login call (E). */
export async function preparedTotp(s: PreparedSession, resolver: MultiFactorResolver, code: string): Promise<User> {
  s.startSeq = currentSeq();
  const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID) ?? resolver.hints[0];
  const cred = await preparedStep(s.prepared, resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code.trim())));
  return cred.user;
}

/**
 * Login screen: move the prepared login in. The login-submit record conversion and the logout pending consumption
 * (B ①⑤) wait until a getMyAccount allows the new login (device.confirmLoginSubmit): here, under the same lock as
 * the move, only the marker is written (with the pending's uid seen now). A failed login leaves records and the
 * pending untouched. D7's new-uid login (password_login) is not a login screen submit and writes no marker.
 */
export async function commitLogin(s: PreparedSession, user: User, persistence: Persistence, kind: "login" | "password_login" = "login") {
  return commitPrepared(s.prepared, user, {
    persistence,
    kind,
    startSeq: s.startSeq,
    acceptSameUid: kind === "password_login",
    afterMove: kind === "login" ? (rec) => writeLoginConfirm({ uid: user.uid, seq: rec.seq, pendingUid: readPending()?.uid ?? null }) : undefined,
  });
}

/** The login this tab holds now, as a lineage (SDK uid, mySeq): what a flow started here may end later. */
export function currentLineage(): Lineage | null {
  const u = staffAuth().currentUser;
  if (!u || u.isAnonymous) return null;
  return { uid: u.uid, seq: readMySeq() ?? -1 };
}

export const disposePrepared = (s: PreparedSession | null | undefined) => s?.prepared.dispose();

/** Re-auth result: done, or the admin TOTP step. */
export type ReauthStep = { kind: "done" } | { kind: "mfa"; finish: (code: string) => Promise<void>; cancel: () => Promise<void> };

/**
 * Password re-check (9.10, 5-minute re-auth): sign in again as the same uid on a prepared auth and move the result
 * in (same persistence as the record). D2 then runs from the session load of the new token.
 */
export async function staffReauth(password: string): Promise<ReauthStep> {
  const cur = staffAuth().currentUser;
  if (!cur?.email) throw new Error("로그인이 필요합니다.");
  const uid = cur.uid;
  const persistence: Persistence = readAuthRecord()?.persistence ?? sdkPersistence();
  const r = await preparedSignIn(cur.email, password);
  const move = async (user: User, s: PreparedSession) => {
    if (user.uid !== uid) {
      await s.prepared.dispose();
      throw new Error("다른 계정으로는 확인할 수 없습니다.");
    }
    await commitPrepared(s.prepared, user, { persistence, kind: "reauth", startSeq: s.startSeq, requireUid: uid });
    await staffAuth().currentUser?.getIdToken(true).catch(() => undefined);
  };
  if (r.kind === "user") {
    await move(r.user, r.session);
    return { kind: "done" };
  }
  return {
    kind: "mfa",
    finish: async (code: string) => move(await preparedTotp(r.session, r.resolver, code), r.session),
    cancel: () => r.session.prepared.dispose(),
  };
}

/** signOut of the shared staff login with the logout record, under the lock. */
export async function staffSignOut(): Promise<void> {
  const run = async () => {
    if (staffAuth().currentUser) await signOutRecorded();
  };
  await withAuthLock(run).catch(run);
}

/**
 * signOut only when the shared login is one of `mine` (E: the login this flow moved in, or the same uid with
 * loginSeq <= the seq it started with). Another tab's newer login stays. Returns whether it signed out.
 */
export async function staffSignOutIf(mine: (Lineage | null | undefined)[]): Promise<boolean> {
  const lines = mine.filter((l): l is Lineage => !!l);
  const run = async () => {
    const u = staffAuth().currentUser;
    if (!u || u.isAnonymous || !ownsLineage(readAuthRecord(), u.uid, lines)) return false;
    await signOutRecorded();
    const m = readLoginConfirm();
    if (m && lines.some((l) => l.uid === m.uid)) writeLoginConfirm(null);
    return true;
  };
  return withAuthLock(run).catch(run);
}
