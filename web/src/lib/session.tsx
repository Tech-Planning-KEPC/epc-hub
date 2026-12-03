// Staff session context. The accounts module provides `getMyAccount` (returns the position account of the
// current login, or throws login_not_active). Anonymous claimant sessions are not staff sessions.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { onIdTokenChanged, signOut, type User } from "firebase/auth";
import { auth } from "./firebase";
import { ApiError, call } from "./api";
import type { AccountType } from "@shared/constants";

export interface MyAccount {
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  holderName: string | null;
  status: string;
  /** 9.14.10 A: this login must change an admin-set password first (getMyAccount with allowMustChange). */
  mustChange?: boolean;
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
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [account, setAccount] = useState<MyAccount | null>(null);
  const [mustChange, setMustChange] = useState(false);
  const [loading, setLoading] = useState(true);

  async function load(u: User | null) {
    setUser(u);
    if (!u || u.isAnonymous) {
      setAccount(null);
      setMustChange(false);
      setLoading(false);
      return;
    }
    try {
      const a = await call<MyAccount>("getMyAccount");
      setAccount(a);
      setMustChange(!!a.mustChange);
    } catch (e) {
      setAccount(null);
      setMustChange(e instanceof ApiError && e.reason === "password_change_required");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => onIdTokenChanged(auth, (u) => void load(u)), []);

  const value: SessionState = {
    loading,
    user,
    account,
    mustChange,
    refresh: () => load(auth.currentUser),
    logout: async () => {
      await signOut(auth);
      setAccount(null);
      setMustChange(false);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}
