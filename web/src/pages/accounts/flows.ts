// Client helpers for the accounts screens: request ids, a SEPARATE Firebase auth instance for the new login of a
// credential op (9.11 2-1: start session and new-uid session must not mix), and callable error mapping.
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, inMemoryPersistence, initializeAuth, type Auth } from "firebase/auth";
import { connectFunctionsEmulator, FunctionsError, getFunctions, httpsCallable, type Functions } from "firebase/functions";
import { FirebaseError } from "firebase/app";
import { REGION } from "@shared/constants";
import { app } from "../../lib/firebase";
import { ApiError } from "../../lib/api";
import { errorText } from "../../lib/errors";

export const newRequestId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 40);

const useEmu = import.meta.env.VITE_USE_EMULATORS === "true";

export interface SideSession {
  app: FirebaseApp;
  auth: Auth;
  functions: Functions;
  dispose(): Promise<void>;
}

/** A throwaway Firebase app whose auth state lives only in memory (never touches the main session). */
export function openSideSession(): SideSession {
  const side = initializeApp(app.options, `side-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const auth = initializeAuth(side, { persistence: inMemoryPersistence });
  const functions = getFunctions(side, REGION);
  if (useEmu) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  }
  return { app: side, auth, functions, dispose: () => deleteApp(side) };
}

/** Like lib/api call(), but on a given Functions instance (side session). */
export async function callOn<Res = unknown, Req = unknown>(functions: Functions, name: string, data?: Req): Promise<Res> {
  try {
    return (await httpsCallable<Req, Res>(functions, name)(data as Req)).data;
  } catch (e) {
    if (e instanceof FunctionsError) {
      const details = (e.details ?? {}) as { reason?: string };
      const reason = details.reason ?? e.code;
      throw new ApiError(e.code, reason, errorText(reason, e.message), details);
    }
    throw e;
  }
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

export const REGISTER_TOKEN_KEY = "epc.registerToken";

export const ACCOUNT_TYPE_TEXT: Record<string, string> = { admin: "관리자", finance: "재정부", chair: "위원장", dept: "부장" };
export const STATUS_TEXT: Record<string, string> = {
  unregistered: "미등록",
  pending_approval: "승인 대기",
  active: "사용 중",
  resetting: "리셋 중",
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
