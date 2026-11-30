// Korean texts for mail-module error reasons.
import { registerErrorTexts } from "../../lib/errors";

registerErrorTexts({
  app_password_format: "앱 비밀번호는 영문 16자리입니다. 띄어쓰기는 빼도 됩니다.",
  change_not_pending: "이 확인 링크는 이미 쓰였거나 더 새로운 변경 요청이 있어 쓸 수 없습니다.",
  link_invalid: "확인 링크가 올바르지 않거나 30분이 지나 만료되었습니다. 변경을 다시 요청해 주세요.",
  mail_job_not_failed: "이 발송 작업은 이미 다시 보내는 중이거나 처리되었습니다.",
  mail_job_not_found: "발송 작업을 찾을 수 없습니다.",
  no_notify_email: "시험 메일을 받을 확인된 알림 이메일이 없습니다. 내 정보에서 알림 이메일을 먼저 등록해 주세요.",
  no_previous_sender: "되돌릴 이전 발송 설정이 없습니다.",
  not_requester: "변경을 요청한 관리자만 적용할 수 있습니다.",
  secret_store_unavailable: "앱 비밀번호를 저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.",
  sender_domain_not_allowed: "교회 메일(kepc.org) 주소만 쓸 수 있습니다.",
  sender_not_configured: "현재 발송 설정이 없습니다. 운영자에게 초기 설정을 요청해 주세요.",
  sender_version_changed: "그사이 발송 설정이 바뀌어 이 변경을 적용할 수 없습니다. 다시 요청해 주세요.",
});
