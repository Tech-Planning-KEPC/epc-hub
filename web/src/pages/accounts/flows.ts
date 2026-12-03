// Client helpers for the accounts screens: request ids, a SEPARATE Firebase auth instance for the new login of a
// credential op (9.11 2-1: start session and new-uid session must not mix), and callable error mapping.
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, inMemoryPersistence, initializeAuth, type Auth } from "firebase/auth";
import { connectFunctionsEmulator, FunctionsError, getFunctions, httpsCallable, type Functions } from "firebase/functions";
import { FirebaseError } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import { REGION } from "@shared/constants";
import { app } from "../../lib/firebase";
import { ApiError } from "../../lib/api";
import { errorText } from "../../lib/errors";

export const newRequestId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 40);

const env = import.meta.env;
const useEmu = env.VITE_USE_EMULATORS === "true";
const emuHost = env.VITE_EMU_HOST || "127.0.0.1";
const emuPort = (v: string | undefined, d: number) => Number(v) || d;

export interface SideSession {
  app: FirebaseApp;
  auth: Auth;
  functions: Functions;
  dispose(): Promise<void>;
}

/**
 * A throwaway Firebase app whose auth state lives only in memory (never touches the main session). It gets the same
 * App Check provider as the main app (lib/firebase.ts) so its callables pass App Check enforcement too (10.3).
 */
export function openSideSession(): SideSession {
  const side = initializeApp(app.options, `side-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const siteKey = env.VITE_RECAPTCHA_SITE_KEY;
  if (siteKey) initializeAppCheck(side, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: true });
  const auth = initializeAuth(side, { persistence: inMemoryPersistence });
  const functions = getFunctions(side, REGION);
  if (useEmu) {
    connectAuthEmulator(auth, `http://${emuHost}:${emuPort(env.VITE_EMU_AUTH_PORT, 9099)}`, { disableWarnings: true });
    connectFunctionsEmulator(functions, emuHost, emuPort(env.VITE_EMU_FUNCTIONS_PORT, 5001));
  }
  return { app: side, auth, functions, dispose: () => deleteApp(side) };
}

/** Same as lib/api dropUndefined: the callable SDK sends `undefined` as `null`, which `.optional()` schemas reject. */
function dropUndefined(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropUndefined);
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, dropUndefined(x)]));
  }
  return v;
}

/** Like lib/api call(), but on a given Functions instance (side session). */
export async function callOn<Res = unknown, Req = unknown>(functions: Functions, name: string, data?: Req): Promise<Res> {
  try {
    return (await httpsCallable<Req, Res>(functions, name)(dropUndefined(data) as Req)).data;
  } catch (e) {
    if (e instanceof FunctionsError) {
      const details = (e.details ?? {}) as { reason?: string };
      const reason = details.reason ?? e.code;
      throw new ApiError(e.code, reason, errorText(reason, e.message), details);
    }
    throw new ApiError("unknown", "unknown", "오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.");
  }
}

/**
 * Request id for a credential op that survives a reload of the same tab (9.11 끊긴 경우): pressing again after a lost
 * response continues (or reports done for) the SAME op. `scope` binds it to one link token / login; a different
 * scope starts fresh.
 */
export function storedRequestId(key: string, scope: string, fresh = false): string {
  const k = `epc.credReq.${key}`;
  if (!fresh) {
    try {
      const v = JSON.parse(sessionStorage.getItem(k) ?? "null") as { scope?: string; id?: string } | null;
      if (v?.scope === scope && v.id) return v.id;
    } catch {
      /* ignore */
    }
  }
  const id = newRequestId();
  sessionStorage.setItem(k, JSON.stringify({ scope, id }));
  return id;
}

export const clearStoredRequestId = (key: string) => sessionStorage.removeItem(`epc.credReq.${key}`);

/** Short non-secret fingerprint of a link token, so the token itself is not stored twice. */
export function scopeOf(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `${s.length}.${(h >>> 0).toString(36)}`;
}

/** User-facing message for any error thrown by call() or the Auth SDK. */
export function messageOf(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof FirebaseError) {
    if (e.code === "auth/too-many-requests") return "시도가 너무 많습니다. 잠시 뒤 다시 해 주세요.";
    if (e.code === "auth/invalid-verification-code" || e.code === "auth/totp-challenge-timeout") return "인증 앱 코드가 맞지 않습니다. 새 코드로 다시 해 주세요.";
    if (e.code === "auth/network-request-failed") return "인터넷 연결을 확인해 주세요.";
    return "아이디 또는 비밀번호가 맞지 않습니다.";
  }
  return "오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.";
}

export const reasonOf = (e: unknown) => (e instanceof ApiError ? e.reason : null);

/** Read #t=<token> from the address bar, then remove it (10.3 토큰 유출 방지). */
export function takeHashToken(): string | null {
  const m = /[#&]t=([^&]+)/.exec(window.location.hash);
  if (!m) return null;
  const token = decodeURIComponent(m[1]);
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return token;
}

/** getLoginStage answer (9.14.4 1)). */
export type LoginStage = { stage: "password"; email: string } | { stage: "register"; loginId: string } | { stage: "pending" };

/** Public facts about the account that already holds a verified personal email (9.14.9: no holder data). */
export interface PublicConflict {
  label: string;
  accountType: string;
  committeeName: string | null;
  state: "active" | "pending";
}

/** "○○위원회 △△부 부장 계정" style text of a conflict. */
export function conflictText(c: PublicConflict): string {
  const committee = c.committeeName && !c.label.startsWith(c.committeeName) ? `${c.committeeName} ` : "";
  return `${committee}${c.label}`;
}

export const ACCOUNT_TYPE_TEXT: Record<string, string> = { admin: "관리자", finance: "재정부", chair: "위원장", dept: "부장" };
export const STATUS_TEXT: Record<string, string> = {
  unregistered: "초기화됨",
  pending_approval: "승인 대기",
  active: "사용 중",
  resetting: "초기화 중",
  disabled: "정지",
  closed: "종료",
};
export const STATUS_BADGE: Record<string, string> = {
  unregistered: "warn",
  pending_approval: "warn",
  active: "ok",
  resetting: "danger",
  disabled: "danger",
  closed: "",
};

export const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString("ko-KR", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-";
