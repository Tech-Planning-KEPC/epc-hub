// Korean texts for payments reason codes (functions/src/payments).
import { registerErrorTexts } from "../../lib/errors";

registerErrorTexts({
  amount_mismatch: "확인 금액이 합계와 다릅니다. 수표에 쓴 금액을 다시 확인해 주세요.",
  bundle_mismatch: "수취인, 보낼 곳, 청구인 이메일이 모두 같은 청구만 한 수표로 묶을 수 있습니다.",
  check_number_invalid: "수표 번호는 숫자만 넣어 주세요.",
  check_number_used: "이미 쓴 수표 번호입니다. 무효 처리한 수표의 번호도 다시 쓸 수 없습니다.",
  claim_not_pending: "수표 발송 대기 상태가 아닌 청구가 있습니다. 목록을 새로 고쳐 주세요.",
  duplicate_claim_ids: "같은 청구가 두 번 선택되었습니다.",
  idempotency_conflict: "이전 발송 요청과 내용이 다릅니다. 화면을 새로 고친 뒤 다시 시도해 주세요.",
  issued_date_invalid: "발행일이 올바르지 않습니다.",
  link_invalid: "링크가 올바르지 않거나 만료되었습니다. 메일의 링크를 다시 열거나, 새 링크를 받아 주세요.",
  memo_required: "은행 결제 확인 메모를 5자 이상 적어 주세요.",
  payment_mismatch: "청구 상태가 수표 정보와 맞지 않습니다. 재정부에 문의해 주세요.",
  payment_not_found: "수표 기록을 찾을 수 없습니다.",
  payment_not_sent: "발송 상태인 수표만 처리할 수 있습니다. 목록을 새로 고쳐 주세요.",
  payment_not_void: "무효 처리된 수표가 아닙니다.",
  payment_void: "이 수표는 무효 처리되었습니다. 새 수표가 발송되면 새 메일의 링크를 사용해 주세요.",
  physical_status_already_recorded: "이미 회수 또는 지급 중지 확인이 기록되어 있습니다.",
  reason_too_short: "사유를 5자 이상 적어 주세요.",
  void_physical_pending: "이 청구의 이전 수표가 무효 처리된 뒤 회수 또는 지급 중지 확인이 기록되지 않았습니다. 먼저 기록해 주세요.",
});
