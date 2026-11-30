// Korean texts for duplicates-module reason codes (design 6.8).
import { registerErrorTexts } from "../../lib/errors";

registerErrorTexts({
  alias_key_taken: "이 상호는 이미 다른 별칭 묶음에 들어 있습니다.",
  alias_name_empty: "비어 있는 상호가 있습니다. 상호를 확인해 주세요.",
  alias_needs_two: "서로 다른 상호를 두 개 이상 넣어 주세요.",
  alias_not_found: "별칭 묶음을 찾을 수 없습니다. 목록을 새로 불러 주세요.",
  candidates_changed: "후보가 바뀌었습니다. 다시 확인해 주세요.",
  candidates_unstable: "후보가 계속 바뀌고 있습니다. 잠시 뒤 다시 열어 주세요.",
  claim_not_found: "청구서를 찾을 수 없습니다.",
  claim_not_in_review: "검토 중인 청구서가 아닙니다.",
  cursor_invalid: "페이지 정보가 올바르지 않습니다. 처음부터 다시 열어 주세요.",
  not_exception_receipt: "중복 예외 요청이 없는 영수증입니다.",
  receipt_not_in_round: "이번 회차에 없는 영수증입니다.",
  round_changed: "청구 회차가 바뀌었습니다. 화면을 새로 열어 주세요.",
  scan_not_ackable: "후보 계산이 부분 결과이거나 실패한 경우에만 확인할 수 있습니다.",
  snapshot_invalid: "확인 화면 정보가 올바르지 않습니다. 화면을 새로 열어 주세요.",
  scan_pending: "참고 후보 계산이 아직 끝나지 않았습니다.",
  scan_unacknowledged: "후보 계산 결과(부분 결과·실패)를 먼저 확인해 주세요.",
  duplicate_unconfirmed: "중복 예외 요청 영수증을 모두 [중복 아님 확인]해야 승인할 수 있습니다.",
  duplicate_changed: "확인 뒤 같은 날짜·금액의 영수증이 바뀌었습니다. 다시 확인해 주세요.",
});
