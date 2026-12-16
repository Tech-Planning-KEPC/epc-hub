// 9.10.2 G: screen texts of "remember this device" (staff screens are Korean only, 8.3.7). `{끝}` = sessionUntil as
// a Pacific date (dates.endText). Every server reason code of D1-D6 and the session refusals maps here.
import { endText } from "./dates";

export const RM = {
  checkbox: "이 기기 기억하기 (공용 컴퓨터에서는 끄세요)",
  keepLegacy: "이 기기에 로그인 유지 (공용 컴퓨터에서는 끄세요)",
  lastDayLabel: "기억할 마지막 날",
  lastDayHelp: "이 날 밤 12시(태평양 시간)까지 이 기기에서는 아이디·비밀번호 없이 들어옵니다.",
  otherTabs: "이 브라우저의 다른 탭도 이 로그인으로 바뀝니다",
  iphone: "아이폰은 오래 열지 않으면 다시 로그인해야 할 수 있습니다. 홈 화면에 추가해 쓰면 유지에 도움이 됩니다.",
  outOfRange: "내일부터 1년 안의 날짜를 고르세요",
  checking: "기억 확인 중",
  checkingLogin: "로그인을 확인하는 중…",
  refreshForOtherTab: "다른 탭의 로그인을 확인하려면 새로고침하세요",
  refreshForLogin: "로그인을 확인하려면 새로고침하세요",
  loadFailed: "화면을 불러오지 못했습니다.",
  logoutPendingLogin: "이전 로그아웃을 마무리하는 중입니다",
  logoutInProgress: "로그아웃 처리 중",
  logoutNotDoneOtherTab: "다른 탭에서 새로 로그인해 이 탭의 로그아웃은 하지 않았습니다.",
  logoutUnconfirmed: "이 기기의 기억을 서버에서 지우지 못했습니다. 다른 기기의 내 정보에서 [해제]할 수 있습니다.",
  adminNotAllowed: "관리자 계정은 기억 기간을 늘리지 않습니다. 이 기기에서 30일 동안 로그인이 유지됩니다.",
  releasedThisDevice: "이 기기의 기억을 해제해 로그아웃했습니다.",
  allDone: "모든 기기에서 로그아웃했습니다.",
  allDoneAdmin: "이 계정의 모든 기기를 로그아웃했습니다.",
  allFailed: "모든 기기에서 로그아웃하지 못했습니다. 다시 시도해 주세요.",
  allChecking: "처리 결과를 확인하는 중…",
  allFinalUnknown: "이전 요청의 처리 여부를 확인할 수 없어 다시 실행하지 않았습니다. 기기 목록을 확인하고 필요하면 다시 로그아웃해 주세요.",
  allReleasedUnconfirmed: "이 기기는 로그아웃되었습니다. 다른 기기의 로그아웃이 완료됐는지는 확인하지 못했습니다. 다시 로그인해 [내 정보]의 기억된 기기를 확인해 주세요.",
  targetChanged: "담당자가 바뀌었습니다. 확인 뒤 다시 로그아웃해 주세요.",
  allConfirm: "이 기기도 로그아웃됩니다. 몇 초 뒤 다시 로그인할 수 있습니다.",
  lostPhone: "휴대폰을 잃어버리면 다른 기기에서 [해제]하거나 관리자·위원장에게 알리세요. 해제 전에 이미 끝난 승인은 되돌려지지 않습니다.",
  sevenDaysLeft: "로그인 유지 기간이 7일 남았습니다",
  releaseChecking: "해제를 확인하는 중",
  sessionReleasedJustNow: "방금 모든 기기에서 로그아웃했습니다. 5초 뒤 다시 로그인해 주세요.",
  d7Expired: "기억 기간이 끝나 다시 기억하지 않았습니다.",
  pwNotChanged: "비밀번호를 바꾸지 않았습니다. 다시 시도해 주세요.",
  pwUnknown: "비밀번호 변경 결과를 확인하지 못했습니다. 새 비밀번호로 로그인해 보고, 안 되면 이전 비밀번호로 로그인해 주세요.",
} as const;

const withEnd = (s: string, until: number | null | undefined) => {
  const e = endText(until);
  return e ? `${s} 이 로그인은 ${e}까지 유지됩니다.` : s;
};

/** D1 failure texts (G). `retry` = show [다시 시도]. */
export function registerFailText(reason: string, sessionUntil: number | null | undefined): { text: string; retry: boolean } {
  switch (reason) {
    case "last_day_out_of_range":
      return { text: withEnd(`${RM.outOfRange}.`, sessionUntil), retry: false };
    case "remember_not_allowed":
      return { text: RM.adminNotAllowed, retry: false };
    case "remember_disabled":
      return { text: withEnd("로그인 기기 기억을 잠시 쓸 수 없습니다.", sessionUntil), retry: false };
    default: // remember_conflict, device_ended, reauth_required, undo ok
      return { text: withEnd("이 기기를 기억하지 못했습니다.", sessionUntil), retry: true };
  }
}

/** D2 failure texts (G). */
export function rebindFailText(reason: string, sessionUntil: number | null | undefined): string {
  if (reason === "device_ended" || reason === "device_mismatch") return withEnd("이 기기의 기억이 해제되었습니다.", sessionUntil);
  return withEnd("이 기기를 다시 기억하지 못했습니다.", sessionUntil);
}

export const deviceReleasedText = "이 기기의 기억이 해제되었습니다.";

/** Session refusal codes (C/E) -> the one-time login screen notice (G). */
export const REFUSAL_CODES = new Set(["session_released", "remember_expired", "session_expired", "login_not_active", "unauthenticated"]);

export function refusalText(reason: string, retiredFor?: string | null): string {
  if (reason === "remember_expired") return "기억한 기간이 끝났습니다. 다시 로그인해 주세요.";
  if (reason === "login_not_active" && retiredFor === "account_ended") return "계정이 초기화되었거나 사용이 중지되어 로그아웃되었습니다.";
  if (reason === "login_not_active" && (retiredFor === "password_changed" || retiredFor === "admin_set_expired")) {
    return "비밀번호가 바뀌어 로그아웃되었습니다. 새 비밀번호로 로그인해 주세요.";
  }
  return "로그인이 끝났습니다. 다시 로그인해 주세요.";
}

/** Server reason texts for the shared error map (lib/errors registerErrorTexts). */
export const REMEMBER_ERROR_TEXTS: Record<string, string> = {
  session_released: "로그인이 끝났습니다. 다시 로그인해 주세요.",
  remember_expired: "기억한 기간이 끝났습니다. 다시 로그인해 주세요.",
  remember_not_allowed: RM.adminNotAllowed,
  remember_disabled: "로그인 기기 기억을 잠시 쓸 수 없습니다.",
  remember_conflict: "이 기기를 기억하지 못했습니다.",
  last_day_out_of_range: `${RM.outOfRange}.`,
  device_ended: deviceReleasedText,
  device_mismatch: deviceReleasedText,
  rebind_stale: "로그인 상태가 바뀌었습니다. 잠시 뒤 다시 시도해 주세요.",
  request_unknown: RM.allFinalUnknown,
  request_mismatch: RM.allFinalUnknown,
  request_session_changed: RM.allFinalUnknown,
  request_expired: RM.allFinalUnknown,
  target_changed: RM.targetChanged,
  self_action: "자기 계정에는 할 수 없습니다. [내 정보]의 [모든 기기에서 로그아웃]을 쓰세요.",
  reason_required: "사유를 5자 이상 적어 주세요.",
  forbidden: "권한이 없습니다.",
  start_session_ended: RM.pwNotChanged,
};
