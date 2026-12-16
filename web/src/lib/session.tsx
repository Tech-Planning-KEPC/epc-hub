// Staff session context. The accounts module provides `getMyAccount` (returns the position account of the
// current login, or throws login_not_active). Anonymous claimant sessions are not staff sessions.
// 9.10.2 E (1.26): the shared login generation (epcStaffAuth, Web Lock 'epc-staff-auth'), reconcile with other
// tabs, the logout pending, refusal handling under the lock, the sessionUntil timer, the users/{id} signal
// subscription, the veil ("로그인을 확인하는 중…") and D4 logout. Pure rules: lib/remember/reconcile.ts, records.ts.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { onIdTokenChanged, signOut, type User } from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { useNavigate } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { staffAuth } from "./firebase";
import { ApiError, call } from "./api";
import { registerErrorTexts } from "./errors";
import type { AccountType } from "@shared/constants";
import { finishTiming, startTiming } from "./performance";
import {
  AUTH_RECORD_KEY, PENDING_RECORD_KEY, hasLocks, holdTabLock, markReloadedForSeq, readAuthRecord, readMySeq, readPending,
  readPendingCopy, recordAuthChange, reloadedForSeq, sdkLogin, setMySeq, signOutRecorded, tabAlive, tabId, withAuthLock,
  writePending, writePendingCopy,
} from "./remember/authSync";
import { decidePending, decidePendingCopy, reconcile, refusalApplies, type SdkLogin } from "./remember/reconcile";
import { onPendingFinish, onRefusal, readRecords, writeRecords } from "./remember/records";
import {
  finishPendingRelease, logoutD4, refusalGated, rememberHooks, runSessionLoad, type RememberCtx, type RememberSwitch,
} from "./remember/device";
import { REFUSAL_CODES, REMEMBER_ERROR_TEXTS, RM, refusalText } from "./remember/messages";
import { setRememberNotice } from "./remember/notices";
import { d7MarkerValidFor, d7TabMarkerValid } from "./remember/d7";

registerErrorTexts(REMEMBER_ERROR_TEXTS);

export interface MyAccount {
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  holderName: string | null;
  holderRound: number;
  status: string;
  /** 9.14.10 A: this login must change an admin-set password first (getMyAccount with allowMustChange). */
  mustChange?: boolean;
  loginMailPrompt?: boolean;
  /** 9.14.2 dev (PASSWORD_FORCE_CHANGE=off): the password was set by an admin; the change screen offers [나중에]. */
  adminSetPassword?: boolean;
  /** 9.10.2 B/F (1.26): judged auth_time, the session end (ms or null), the server clock and the remember switch. */
  authTime?: number;
  sessionUntil?: number | null;
  serverTime?: number;
  features?: { rememberDevice?: RememberSwitch };
}

/** The veil over staff screens (E 2·3): checking, a reload request, or a load failure with [다시 시도]. */
export type Veil = null | { kind: "checking" } | { kind: "stale"; text: string } | { kind: "error"; text: string };

interface SessionState {
  loading: boolean;
  user: User | null;
  account: MyAccount | null;
  /**
   * 9.14.10 A: the login has an admin-set password to change. Staff screens send it to PATHS.passwordMustChange.
   * Also true when getMyAccount refuses the session with password_change_required (account is then null).
   */
  mustChange: boolean;
  retryable: boolean;
  /** 1.26: sessionUntil on the device clock (server clock corrected), the remember switch, the veil. */
  sessionUntil: number | null;
  rememberSwitch: RememberSwitch;
  veil: Veil;
  /** A logout pending (E) is left in this browser: /login must not jump to the first screen. */
  logoutPending: boolean;
  refresh: () => Promise<void>;
  finishLogin: () => Promise<MyAccount | null>;
  logout: () => Promise<void>;
  /** The calling session for remember work (uid, auth_time, seq, persistence, admin, switch), or null. */
  rememberCtx: () => RememberCtx | null;
  /** A staff subscription was refused (permission-denied): veil now, ask the server, log out or reopen. */
  reportDenied: () => void;
  /** Re-check the session with the server (after a [다시 시도] or a veil). */
  recheck: () => Promise<void>;
  /** E: bumps when this tab's staff subscriptions must be reopened with the current login generation. */
  subEpoch: number;
}

const Ctx = createContext<SessionState | null>(null);

export function isSessionConnectionError(error: unknown): boolean {
  return (error instanceof ApiError && ["functions/unavailable", "functions/deadline-exceeded"].includes(error.code))
    || (error instanceof FirebaseError && error.code === "auth/network-request-failed");
}

let loginNotice: { state: Record<string, unknown>; at: number } | null = null;
/** The last logout notice for the login screen (once, within a minute), when the navigation state lost it. */
export function takeLoginNotice(): Record<string, unknown> | null {
  const n = loginNotice;
  loginNotice = null;
  return n && Date.now() - n.at < 60_000 ? n.state : null;
}

const isRefusal = (e: unknown): e is ApiError => e instanceof ApiError && REFUSAL_CODES.has(e.reason);

export function SessionProvider({ children }: { children: ReactNode }) {
  const auth = staffAuth();
  const nav = useNavigate();
  const [user, setUser] = useState<User | null>(null);
  const [account, setAccount] = useState<MyAccount | null>(null);
  const [mustChange, setMustChange] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retryable, setRetryable] = useState(false);
  const [sessionUntil, setSessionUntil] = useState<number | null>(null);
  const [rememberSwitch, setRememberSwitch] = useState<RememberSwitch>("off");
  const [veil, setVeil] = useState<Veil>(null);
  const [logoutPending, setLogoutPending] = useState(() => !!readPending());
  const [subEpoch, setSubEpoch] = useState(0);

  const generation = useRef(0);
  const owner = useRef<User | null>(null);
  const current = useRef<{ owner: User; token: string; promise: Promise<MyAccount | null> } | null>(null);
  /** This tab's SDK login (uid, auth_time, persistence) as last read, and the account of the loaded session. */
  const sdk = useRef<SdkLogin | null>(null);
  const acct = useRef<MyAccount | null>(null);
  const sw = useRef<RememberSwitch>("off");
  const ready = useRef(false);
  const busyLogin = useRef(false);
  const untilTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const unsubUser = useRef<(() => void) | null>(null);
  const deniedTries = useRef(0);
  const alive = useRef(true);
  /** Server clock minus device clock at the last getMyAccount (sessionUntil is a server instant). */
  const clockOffset = useRef(0);

  function ctxNow(): RememberCtx | null {
    const s = sdk.current;
    const a = acct.current;
    const seq = readMySeq();
    if (!s || !a || seq == null) return null;
    return { uid: s.uid, authTime: s.authTime, seq, persistence: s.persistence, isAdmin: a.accountType === "admin", sw: sw.current };
  }

  function clearTimers() {
    clearTimeout(untilTimer.current);
    unsubUser.current?.();
    unsubUser.current = null;
  }

  function goLogin(notice: string | null, extra: Record<string, unknown> = {}) {
    if (!alive.current) return;
    setVeil(null);
    const state = notice ? { notice, noticeTone: "info", ...extra } : extra;
    // Kept aside too: a redirect from a staff screen that lost its account may replace the navigation state.
    loginNotice = { state, at: Date.now() };
    nav(PATHS.login, { replace: true, state });
  }

  /** E 거부 처리: compare under the lock, then log out with the reason's notice. */
  async function handleRefusal(e: ApiError, started: { uid: string; authTime: number; seq: number } | null, source?: "register") {
    // A flow ending this very session is running ([해제] of this device, all devices): it logs out with its notice.
    if (refusalGated()) {
      setTimeout(() => void recheck(), 30_000);
      return;
    }
    // D7: while this tab's change marker is valid, the old uid's refusal is not a logout (the change screen stays).
    if (d7TabMarkerValid()) return;
    const retiredFor = (e.details?.retiredFor as string | null | undefined) ?? null;
    if (e.reason === "login_not_active" && (retiredFor === "password_changed" || retiredFor === "admin_set_expired") && started && d7MarkerValidFor(started.uid)) {
      setVeil({ kind: "checking" });
      setTimeout(() => void recheck(), 5000);
      return;
    }
    const me = await sdkLogin();
    const judged = e.details?.authTime as number | null | undefined;
    if (judged != null && me && judged !== me.authTime) return void load(auth.currentUser, true).catch(() => undefined);
    const st = started ?? (me ? { uid: me.uid, authTime: me.authTime, seq: readMySeq() ?? -1 } : null);
    if (!st) return;
    // E: without Web Locks a late refusal (for another login than this tab's current one) is not a logout;
    // the screen stays covered with a reload request.
    if (!hasLocks() && me && (me.uid !== st.uid || me.authTime !== st.authTime)) {
      setVeil({ kind: "stale", text: RM.refreshForLogin });
      return;
    }
    let applied = false;
    const act = async () => {
      if (hasLocks() && !refusalApplies(st, readAuthRecord(), me)) return;
      writeRecords(onRefusal(readRecords(), st.uid, e.reason));
      if (readAuthRecord()?.uid === st.uid) await signOutRecorded();
      else await signOut(auth).catch(() => undefined);
      applied = true;
    };
    await withAuthLock(act);
    if (!applied) {
      // A late answer for an older login: drop it and re-check the current one (reopens subscriptions).
      return void load(auth.currentUser, true).catch(() => undefined);
    }
    clearTimers();
    // G: session_released answering D1 right after the login = the just-committed all-devices boundary.
    const justReleased = e.reason === "session_released" && source === "register";
    goLogin(justReleased ? RM.sessionReleasedJustNow : refusalText(e.reason, retiredFor), justReleased ? { blockUntil: Date.now() + 5000 } : {});
  }

  /** Ask the server about the current session (veiled), log out on a refusal, unveil when allowed. */
  async function recheck(): Promise<void> {
    if (!auth.currentUser || auth.currentUser.isAnonymous) return void setVeil(null);
    setVeil({ kind: "checking" });
    try {
      await load(auth.currentUser, true);
    } catch (e) {
      if (isRefusal(e)) return; // handled in load's refusal path
      setVeil({ kind: "error", text: RM.loadFailed });
    }
  }

  function scheduleUntil(untilDeviceMs: number | null) {
    clearTimeout(untilTimer.current);
    if (untilDeviceMs == null) return;
    const wait = untilDeviceMs - Date.now();
    // setTimeout caps at ~24.8 days; re-arm for long remembers.
    untilTimer.current = setTimeout(() => (untilDeviceMs - Date.now() > 1000 ? scheduleUntil(untilDeviceMs) : void recheck()), Math.min(Math.max(wait, 0), 2 ** 31 - 1));
  }

  function subscribeUser(a: MyAccount, started: { uid: string; authTime: number; seq: number }) {
    unsubUser.current?.();
    unsubUser.current = null;
    if (a.mustChange || d7TabMarkerValid()) return;
    // E: listen to users/{accountId} (sessionsChangedAt / status / authUid changes re-evaluate the rules for this
    // token). Firestore is loaded lazily so the first screen bundle stays small.
    const gen = generation.current;
    let cancelled = false;
    unsubUser.current = () => {
      cancelled = true;
    };
    void Promise.all([import("firebase/firestore"), import("./firebaseFirestore")]).then(([fs, { firestore }]) => {
      if (cancelled || gen !== generation.current) return;
      const stop = fs.onSnapshot(
        fs.doc(firestore, "users", a.accountId),
        () => {
          deniedTries.current = 0;
        },
        () => void denied(started),
      );
      unsubUser.current = stop;
    }).catch(() => undefined);
  }

  /** E 2: a subscription refusal. Veil first, then getMyAccount once; reopen with 1 s / 5 s / 30 s, max 3. */
  async function denied(started: { uid: string; authTime: number; seq: number } | null) {
    setVeil({ kind: "checking" });
    unsubUser.current = null;
    try {
      const a = await call<MyAccount>("getMyAccount");
      if (a.authTime != null && started && a.authTime !== started.authTime) return void load(auth.currentUser, true).catch(() => undefined);
      const n = deniedTries.current++;
      if (n >= 3) return void setVeil({ kind: "error", text: RM.loadFailed });
      setTimeout(() => {
        if (acct.current && started) subscribeUser(acct.current, started);
        setSubEpoch((n) => n + 1);
        setVeil(null);
      }, [1000, 5000, 30000][n]);
    } catch (e) {
      if (isRefusal(e)) return void handleRefusal(e, started);
      setVeil({ kind: "error", text: RM.loadFailed });
    }
  }

  async function load(u: User | null, force = false): Promise<MyAccount | null> {
    if (u !== auth.currentUser) return null;
    setUser(u);
    if (owner.current !== u) {
      owner.current = u;
      generation.current++;
      current.current = null;
      acct.current = null;
      clearTimers();
      setAccount(null);
      setMustChange(false);
      setRetryable(false);
      setLoading(!!u && !u.isAnonymous);
    }
    if (!u || u.isAnonymous) {
      generation.current++;
      current.current = null;
      acct.current = null;
      sdk.current = null;
      clearTimers();
      setAccount(null);
      setMustChange(false);
      setRetryable(false);
      setLoading(false);
      setSessionUntil(null);
      return null;
    }

    const tokenGeneration = generation.current;
    let token: string;
    try {
      token = await u.getIdToken();
    } catch (error) {
      if (u === auth.currentUser && tokenGeneration === generation.current) {
        setAccount(null);
        setMustChange(false);
        setRetryable(isSessionConnectionError(error));
        setLoading(false);
      }
      throw error;
    }
    if (u !== auth.currentUser) return null;
    const previous = current.current;
    if (!force && previous?.owner === u && previous.token === token) return previous.promise;
    const id = ++generation.current;
    const started = startTiming();
    let startedTriple: { uid: string; authTime: number; seq: number } | null = null;
    const promise = sdkLogin().then((me) => {
      sdk.current = me;
      startedTriple = me ? { uid: me.uid, authTime: me.authTime, seq: readMySeq() ?? -1 } : null;
      return call<MyAccount>("getMyAccount");
    }).then((a) => {
      if (id !== generation.current || u !== auth.currentUser) return null;
      clockOffset.current = a.serverTime ? a.serverTime - Date.now() : 0;
      const until = a.sessionUntil != null ? a.sessionUntil - clockOffset.current : null;
      acct.current = a;
      sw.current = a.features?.rememberDevice ?? "off";
      setRememberSwitch(sw.current);
      setSessionUntil(until);
      scheduleUntil(until);
      setAccount(a);
      setMustChange(!!a.mustChange);
      setRetryable(false);
      setVeil(null);
      if (startedTriple) subscribeUser(a, startedTriple);
      const ctx = ctxNow();
      if (ctx && !a.mustChange) void runSessionLoad(ctx).catch(() => undefined);
      return a;
    }).catch((e: unknown) => {
      if (id !== generation.current || u !== auth.currentUser) return null;
      current.current = null;
      setAccount(null);
      setMustChange(e instanceof ApiError && e.reason === "password_change_required");
      setRetryable(isSessionConnectionError(e));
      if (isRefusal(e) && !busyLogin.current) void handleRefusal(e, startedTriple);
      throw e;
    }).finally(() => {
      finishTiming("login-account", started);
      if (id === generation.current) setLoading(false);
    });
    current.current = { owner: u, token, promise };
    return promise;
  }

  // ---------- E: reconcile with the shared record ----------

  async function reconcileTab(): Promise<boolean> {
    if (!hasLocks()) return true;
    const me = await sdkLogin();
    sdk.current = me;
    const rec = readAuthRecord();
    const action = reconcile({ sdk: me, record: rec, mySeq: readMySeq(), reloadedForSeq: rec ? reloadedForSeq(rec.seq) : false, busy: busyLogin.current });
    switch (action.kind) {
      case "ok":
        if (action.setMySeq != null) setMySeq(action.setMySeq);
        return true;
      case "write_initial":
        await withAuthLock(() => {
          if (!readAuthRecord() && me) recordAuthChange({ uid: me.uid, authTime: me.authTime, persistence: me.persistence, kind: "login" });
          else if (readAuthRecord()?.uid === me?.uid && readAuthRecord()?.authTime === me?.authTime) setMySeq(readAuthRecord()!.seq);
        });
        return true;
      case "sign_out_self":
        await withAuthLock(() => signOut(auth).catch(() => undefined));
        return false;
      case "wait_then_reload":
        setVeil({ kind: "checking" });
        await new Promise((r) => setTimeout(r, 3000));
        {
          const again = await sdkLogin();
          const r2 = readAuthRecord();
          if (again && r2 && again.uid === r2.uid && again.authTime === r2.authTime) {
            setMySeq(r2.seq);
            setVeil(null);
            return true;
          }
          if (r2) markReloadedForSeq(r2.seq);
          window.location.reload();
        }
        return false;
      case "adopt":
        await withAuthLock(() => {
          if (me) recordAuthChange({ uid: me.uid, authTime: me.authTime, persistence: me.persistence, kind: "login" });
        });
        return true;
      case "stale":
        setVeil({ kind: "stale", text: RM.refreshForOtherTab });
        return false;
    }
  }

  // ---------- E: logout pending ----------

  const pendingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  async function processPending(goneConfirmed = false): Promise<void> {
    clearTimeout(pendingTimer.current);
    if (!hasLocks()) return;
    await auth.authStateReady();
    const me = await sdkLogin();
    let after: null | { notice: string | null; logout: boolean } = null;
    let retryAt: number | null = null;
    let confirmNext = false;
    await withAuthLock(async () => {
      const rec = readAuthRecord();
      const copy = readPendingCopy();
      const p = readPending();
      if (copy && (!p || p.tabId !== tabId())) {
        if (decidePendingCopy(copy, rec, me) === "logout" && me) {
          const ctx: RememberCtx = { uid: me.uid, authTime: me.authTime, seq: readMySeq() ?? 0, persistence: me.persistence, isAdmin: false, sw: "paused" };
          writeRecords(onPendingFinish(readRecords(), me.uid, { authTime: me.authTime, seq: ctx.seq }));
          const unconfirmed = rec?.uid === me.uid ? await finishPendingRelease(ctx) : (await signOut(auth).catch(() => undefined), false);
          after = { notice: unconfirmed ? RM.logoutUnconfirmed : null, logout: true };
        }
        writePendingCopy(null);
      }
      if (!p) return;
      const alivePressed = p.persistence === "session" && p.tabId !== tabId() ? await tabAlive(p.tabId) : undefined;
      const d = decidePending({
        pending: p, record: rec, sdk: me, authReady: true, mySeq: readMySeq(), myTabId: tabId(),
        pressedTabAlive: alivePressed, pressedTabGoneConfirmed: goneConfirmed, nowMs: Date.now(),
      });
      switch (d.kind) {
        case "finish": {
          const ctx: RememberCtx = { uid: me!.uid, authTime: me!.authTime, seq: rec!.seq, persistence: me!.persistence, isAdmin: acct.current?.accountType === "admin", sw: acct.current ? sw.current : "paused" };
          writeRecords(onPendingFinish(readRecords(), p.uid, { authTime: me!.authTime, seq: rec!.seq }));
          const unconfirmed = await finishPendingRelease(ctx);
          writePending(null);
          writePendingCopy(null);
          after = { notice: unconfirmed ? RM.logoutUnconfirmed : null, logout: true };
          break;
        }
        case "new_login":
          writePending(null);
          if (p.tabId === tabId()) after = { notice: RM.logoutNotDoneOtherTab, logout: false };
          break;
        case "logged_out":
        case "gone":
          writeRecords(onPendingFinish(readRecords(), p.uid, { authTime: null, seq: null }));
          writePending(null);
          if (p.tabId === tabId()) writePendingCopy(null);
          break;
        case "recheck_at":
          retryAt = d.atMs;
          confirmNext = true;
          break;
        case "keep":
          if (d.recheckMs) retryAt = Date.now() + d.recheckMs;
          break;
        case "wait":
          retryAt = Date.now() + 1000;
          break;
      }
    });
    setLogoutPending(!!readPending());
    if (retryAt != null) {
      pendingTimer.current = setTimeout(() => void processPending(confirmNext), Math.max(0, retryAt - Date.now()));
    }
    const a = after as null | { notice: string | null; logout: boolean };
    if (a) {
      if (a.logout) goLogin(a.notice);
      else if (a.notice) setRememberNotice({ text: a.notice });
    }
  }

  // ---------- startup and events ----------

  useEffect(() => {
    alive.current = true;
    holdTabLock();
    rememberHooks.onRefusal = (e, ctx, source) => void handleRefusal(e, { uid: ctx.uid, authTime: ctx.authTime, seq: ctx.seq }, source);
    rememberHooks.onSessionUntil = (ms) => {
      const until = ms == null ? null : ms - clockOffset.current;
      setSessionUntil(until);
      scheduleUntil(until);
    };
    rememberHooks.onLoggedOut = (notice) => {
      clearTimers();
      goLogin(notice);
    };
    let unsubscribe = () => undefined as void;
    void (async () => {
      await auth.authStateReady();
      if (readPending() || readPendingCopy()) await processPending();
      await reconcileTab();
      ready.current = true;
      unsubscribe = onIdTokenChanged(auth, (u) => {
        void (async () => {
          if (u && !u.isAnonymous && !busyLogin.current) await reconcileTab();
          await load(auth.currentUser).catch(() => undefined);
        })();
      });
    })();

    const onStorage = (ev: StorageEvent) => {
      if (ev.key === AUTH_RECORD_KEY && ready.current && !busyLogin.current) {
        // E: the generation moved in another tab: close subscriptions, reconcile, re-check with the current login.
        clearTimers();
        void reconcileTab().then((ok) => {
          setSubEpoch((n) => n + 1);
          return ok ? load(auth.currentUser, true).catch(() => undefined) : undefined;
        });
      }
      if (ev.key === PENDING_RECORD_KEY) {
        setLogoutPending(!!readPending());
        if (readPending()) void processPending();
      }
    };
    let hiddenAt = 0;
    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      // E 3: back from sleep / background: veil until the server confirms (skip very short switches).
      if (acct.current && Date.now() - hiddenAt > 2000) void recheck();
    };
    const onOnline = () => {
      if (acct.current) void recheck();
    };
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      alive.current = false;
      generation.current++;
      owner.current = null;
      current.current = null;
      clearTimers();
      clearTimeout(pendingTimer.current);
      unsubscribe();
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  const value: SessionState = {
    loading,
    user,
    account,
    mustChange,
    retryable,
    sessionUntil,
    rememberSwitch,
    veil,
    logoutPending,
    refresh: () => load(auth.currentUser, true).then(() => undefined).catch(() => undefined),
    finishLogin: async () => {
      busyLogin.current = true;
      try {
        sdk.current = await sdkLogin();
        return await load(auth.currentUser);
      } finally {
        busyLogin.current = false;
      }
    },
    logout: async () => {
      const pressedAt = Date.now();
      const ctx = ctxNow();
      const rec = readAuthRecord();
      const me = sdk.current;
      generation.current++;
      current.current = null;
      clearTimers();
      sessionStorage.removeItem("epcReleaseAll");
      const r = await logoutD4(ctx, pressedAt);
      if (r === "pending" && me) {
        // E: no lock in 3 s (another tab is logging in / re-authenticating): leave a logout pending, no signOut.
        writePending({ uid: me.uid, authTime: me.authTime, persistence: me.persistence, seqAtPress: rec?.seq ?? 0, tabId: tabId(), pressedAt });
        if (me.persistence === "session") writePendingCopy({ uid: me.uid, authTime: me.authTime, seqAtPress: rec?.seq ?? 0 });
        setLogoutPending(true);
        setVeil({ kind: "checking" });
        nav(PATHS.login, { replace: true });
        void processPending();
        return;
      }
      acct.current = null;
      setAccount(null);
      setMustChange(false);
      setRetryable(false);
      setVeil(null);
      if (r === "stale") return goLogin(RM.logoutNotDoneOtherTab);
      goLogin(r === "unconfirmed" ? RM.logoutUnconfirmed : null);
    },
    rememberCtx: ctxNow,
    reportDenied: () => void denied(sdk.current ? { uid: sdk.current.uid, authTime: sdk.current.authTime, seq: readMySeq() ?? -1 } : null),
    recheck,
    subEpoch,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}

/** The session when inside a SessionProvider, else null (hooks shared with non-staff screens). */
export function useOptionalSession(): SessionState | null {
  return useContext(Ctx);
}
