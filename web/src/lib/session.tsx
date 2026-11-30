// Staff session context. The accounts module provides `getMyAccount` (returns the position account of the
// current login, or throws login_not_active). Anonymous claimant sessions are not staff sessions.
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { onIdTokenChanged, signOut, type User } from "firebase/auth";
import { auth } from "./firebase";
import { call } from "./api";
import type { AccountType } from "@shared/constants";

export interface MyAccount {
  accountId: string;
  accountType: AccountType;
  scopeCode: string | null;
  label: string;
  holderName: string | null;
  status: string;
}

interface SessionState {
  loading: boolean;
  user: User | null;
  account: MyAccount | null;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [account, setAccount] = useState<MyAccount | null>(null);
  const [loading, setLoading] = useState(true);

  async function load(u: User | null) {
    setUser(u);
    if (!u || u.isAnonymous) {
      setAccount(null);
      setLoading(false);
      return;
    }
    try {
      setAccount(await call<MyAccount>("getMyAccount"));
    } catch {
      setAccount(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => onIdTokenChanged(auth, (u) => void load(u)), []);

  const value: SessionState = {
    loading,
    user,
    account,
    refresh: () => load(auth.currentUser),
    logout: async () => {
      await signOut(auth);
      setAccount(null);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}
