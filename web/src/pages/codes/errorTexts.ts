// Korean texts for the codes module's server reason codes.
import { registerErrorTexts } from "../../lib/errors";

registerErrorTexts({
  item_code_format: "항목 코드는 고른 부서 번호 뒤에 숫자 두 자리 이상을 붙여야 합니다. (예: 10.1 → 10.105)",
  item_code_exists: "이미 있는 항목 코드입니다. 사용 중지된 코드라면 목록에서 [다시 켜기]를 누르세요.",
  item_code_not_found: "항목 코드를 찾을 수 없습니다. 화면을 새로 고쳐 주세요.",
  department_not_found: "부서를 찾을 수 없습니다.",
  department_inactive: "사용 중지된 부서에는 항목을 추가할 수 없습니다.",
  committee_not_found: "위원회를 찾을 수 없습니다.",
  committee_inactive: "사용 중지된 위원회입니다. 먼저 위원회를 다시 켜 주세요.",
  code_exists: "이미 있는 번호입니다.",
  slug_required: "청구할 수 있게 하려면 영어 이름(계정 아이디)이 필요합니다.",
  slug_format: "영어 이름은 영어 소문자, 숫자, 가운데 '-'만 쓸 수 있습니다. (예: new-life)",
  slug_reserved: "쓸 수 없는 영어 이름입니다. 다른 이름을 정해 주세요.",
  slug_taken: "이미 다른 곳에서 쓰는 영어 이름입니다.",
  slug_immutable: "영어 이름(계정 아이디)은 한 번 정하면 바꿀 수 없습니다.",
  account_id_taken: "이 영어 이름으로 된 계정이 이미 다른 직책에 쓰이고 있습니다.",
  account_closed: "이 영어 이름의 계정은 이미 종료되었습니다. 다른 영어 이름을 쓰세요.",
  org_closed: "이미 종료되어 다시 켤 수 없습니다.",
});
