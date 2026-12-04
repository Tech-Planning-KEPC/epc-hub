// Staff session context. The accounts module provides `getMyAccount` (returns the position account of the
// current login, or throws login_not_active). Anonymous claimant sessions are not staff sessions.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { onIdTokenChanged, signOut, type User } from "firebase/auth";
import { FirebaseError } from "firebase/app";
import { staffAuth } from "./firebase";
import { ApiError, call } from "./api";
import type { AccountType } from "@shared/constants";
import { finishTiming, startTiming } from "./performance";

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
}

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
  refresh: () => Promise<void>;
  finishLogin: () => Promise<MyAccount | null>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function isSessionConnectionError(error: unknown): boolean {
  return (error instanceof ApiError && ["functions/unavailable", "functions/deadline-exceeded"].includes(error.code))
    || (error instanceof FirebaseError && error.code === "auth/network-request-failed");
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const auth = staffAuth();
  const [user, setUser] = useState<User | null>(null);
  const [account, setAccount] = useState<MyAccount | null>(null);
  const [mustChange, setMustChange] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retryable, setRetryable] = useState(false);

  const generation = useRef(0);
  const owner = useRef<User | null>(null);
  const current = useRef<{ owner: User; token: string; promise: Promise<MyAccount | null> } | null>(null);

  async function load(u: User | null, force = false): Promise<MyAccount | null> {
    if (u !== auth.currentUser) return null;
    setUser(u);
    if (owner.current !== u) {
      owner.current = u;
      generation.current++;
      current.current = null;
      setAccount(null);
      setMustChange(false);
      setRetryable(false);
      setLoading(!!u && !u.isAnonymous);
    }
    if (!u || u.isAnonymous) {
      generation.current++;
      current.current = null;
      setAccount(null);
      setMustChange(false);
      setRetryable(false);
      setLoading(false);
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
    const promise = call<MyAccount>("getMyAccount").then((a) => {
      if (id !== generation.current || u !== auth.currentUser) return null;
      setAccount(a);
      setMustChange(!!a.mustChange);
      setRetryable(false);
      return a;
    }).catch((e: unknown) => {
      if (id !== generation.current || u !== auth.currentUser) return null;
      current.current = null;
      setAccount(null);
      setMustChange(e instanceof ApiError && e.reason === "password_change_required");
      setRetryable(isSessionConnectionError(e));
      throw e;
    }).finally(() => {
      finishTiming("login-account", started);
      if (id === generation.current) setLoading(false);
    });
    current.current = { owner: u, token, promise };
    return promise;
  }

  useEffect(() => {
    const unsubscribe = onIdTokenChanged(auth, (u) => void load(u).catch(() => undefined));
    return () => {
      generation.current++;
      owner.current = null;
      current.current = null;
      unsubscribe();
    };
  }, []);

  const value: SessionState = {
    loading,
    user,
    account,
    mustChange,
    retryable,
    refresh: () => load(auth.currentUser, true).then(() => undefined).catch(() => undefined),
    finishLogin: () => load(auth.currentUser),
    logout: async () => {
      generation.current++;
      current.current = null;
      setAccount(null);
      setMustChange(false);
      setRetryable(false);
      await signOut(auth);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}
