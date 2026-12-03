// Error texts on claimant screens (design 8.3.7). Korean: exactly what the screens showed before (ApiError.message,
// errorText). English: the en.ts text of the server reason code; an unknown code keeps the server's (Korean) text,
// except the generic "오류가 발생했습니다" message, which has an English version.
import { ApiError } from "../lib/api";
import { errorText } from "../lib/errors";
import { hasKey, useT, type MsgKey, type TFunc } from "./index";

/** Text for a bare reason code (upload errors, form field reasons). */
export function reasonText(t: TFunc, reason: string): string {
  const key = `err.${reason}`;
  if (t.lang === "ko") return reason === "upload_failed" ? t("err.upload_failed") : errorText(reason);
  if (hasKey(key)) return t(key);
  return t("err.generic");
}

/** Text for a caught error: ApiError → its reason's text, anything else → `fallback`. */
export function errorMessage(t: TFunc, e: unknown, fallback: MsgKey): string {
  if (!(e instanceof ApiError)) return t(fallback);
  if (t.lang === "ko") return e.message;
  const key = `err.${e.reason}`;
  if (hasKey(key)) return t(key);
  if (e.message === errorText("internal")) return t("err.generic");
  return e.message;
}

/** Hook form of the two helpers for the current language. */
export function useErrorText() {
  const t = useT();
  return {
    fromError: (e: unknown, fallback: MsgKey) => errorMessage(t, e, fallback),
    fromReason: (reason: string) => reasonText(t, reason),
  };
}
