// Server `reason` codes -> Korean messages. Modules add their codes here (keep alphabetical within a block).
const TEXT: Record<string, string> = {
  unauthenticated: "로그인이 필요합니다.",
  session_expired: "로그인한 지 30일이 지났습니다. 다시 로그인해 주세요.",
  reauth_required: "보안을 위해 비밀번호를 다시 입력해 주세요.",
  totp_required: "관리자는 2단계 인증으로 로그인해야 합니다.",
  login_not_active: "이 로그인은 더 이상 사용할 수 없습니다. 다시 로그인해 주세요.",
  permission_denied: "권한이 없습니다.",
  invalid_input: "입력값이 올바르지 않습니다.",
  rate_limited: "요청이 너무 많습니다. 잠시 뒤 다시 시도해 주세요.",
  not_found: "찾을 수 없습니다.",
  wrong_account_type: "이 계정으로는 할 수 없는 일입니다.",
};

const GENERIC = "오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.";
/** Callable error codes (not reason codes) that have no useful text for users. */
const RAW_CODES = new Set(["internal", "unknown", "unavailable", "deadline-exceeded", "aborted", "cancelled", "data-loss"]);

export function errorText(reason: string, fallback?: string): string {
  if (TEXT[reason]) return TEXT[reason];
  if (RAW_CODES.has(reason)) return GENERIC;
  // A server message that is just a snake_case reason code or an English SDK message is not shown to users.
  if (!fallback || /^[\x00-\x7F]*$/.test(fallback)) return GENERIC;
  return fallback;
}

export function registerErrorTexts(more: Record<string, string>) {
  Object.assign(TEXT, more);
}
