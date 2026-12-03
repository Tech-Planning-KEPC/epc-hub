# 구현·시험·배포 수행 지시문 (Codex용)

- 작성일: 2026-12-02 (PT)
- 기준: `doc/design.md` **1.22 (확정)**
- 대상: 설계서에 확정되었지만 아직 코드에 없는 모든 것을 **설계와 정합하게** 구현하고, 시험으로 검증하고, **개발 프로젝트에만** 배포한다.
- 이 문서는 지금까지 이 저장소에서 써 온 작업 방식을 그대로 옮긴 것이다. 설계서와 이 문서가 다르면 **설계서가 우선**이다.

---

## 1. 기준 문서와 읽는 순서

1. **`doc/design.md`** — 유일한 설계 기준. 맨 위 "문서 버전" 줄이 현재 상태다.
   - 같은 주제에 "N차 리뷰 반영" 소절이 있으면 **그 소절이 앞 절보다 우선**이다. 예:
     - 9.14.10은 9.14.1~9.14.9보다 우선한다.
     - 7.5.1은 7.5보다, 8.4.1은 8.4보다 우선한다.
   - 15장 "결정 사항"의 Q 표는 사용자 결정이다. **사용자 결정은 바꾸지 않는다.**
2. **`doc/history/design-changelog.md`** — 버전별 변경 요약. 무엇이 새로 생겼는지 빨리 찾을 때 쓴다.
3. **`doc/history/reviews/`** — 리뷰 요청서(`…-request.md`)와 결과(`…-review-N.md`). 결과의 "구현 중" 항목(I·H·S·M 번호)과 "검증 사례" 목록은 **구현 요구 사항으로 취급**한다.
4. `doc/performance-design.md` — 1.22로 본 설계에 통합되었다. 측정 방법 같은 세부를 볼 때만 참고한다.

## 2. 시작 전에 할 일

1. `git status`로 작업 트리를 확인한다.
   - 설계 문서와 리뷰 파일이 커밋되지 않았으면, 구현에 앞서 **설계 문서만 묶어 한 번 커밋**한다(메시지 예: `design 1.20.3–1.22 final: Q67, Q68, Q69`).
   - 다른 사람이 작업 중인 파일이 섞여 있으면 커밋하지 말고 사용자에게 묻는다.
2. **코드와 설계의 차이 목록**을 먼저 만든다. 최소한 아래 3장의 항목을 포함한다.
   - 설계서에서 "검토 중", "구현 중", "1.20.3", "1.21", "1.22", "Q67", "Q68", "Q69"를 찾는다.
   - 관련 코드를 열어 이미 구현된 것과 빠진 것을 표로 정리한다.
   - 이 표를 작업 계획으로 쓴다.
3. 개발 서버 배포 전에는 `firebase projects:list`와 `gcloud auth application-default print-access-token`으로 로그인 상태를 확인한다.
   - 만료되었으면 사용자에게 터미널에서 다음 중 필요한 것을 실행해 달라고만 부탁한다.
     - `firebase login --reauth`
     - `gcloud auth application-default login --no-launch-browser`
   - **로그인 링크·코드를 채팅에 붙여 달라고 하지 않는다.**

## 3. 구현할 것

### 3.1 1.20.3 — 재정부 이관 전 청구자 수정·취소 (Q67)

- **설계:** §6 상태표·규칙, §6.1, §6.6~6.8, §6.10, §7.1~7.2, §8.1·8.3(⑦ 개인 조회), §10.3, §14, Q27·Q67
- **리뷰:** `2026-12-02-codex-design-re-review-33.md`. F1~F6은 설계에 반영되어 있다. **I1~I14와 4장의 회귀 사례 26개**를 구현·시험한다.
- **반드시 지킬 것**
  - 수정·취소 가능 판단을 **공유 함수 하나**(예: `shared`의 `claimantActions(claim)`)로 모은다. 서버(수정 시작, 다시 제출, 취소, 조회, 링크 발급, 링크 재발송)와 웹 화면이 모두 이 함수를 쓴다.
  - 회차 한도는 확정된 Q27을 따른다: 최초 제출, 자발적 수정, 반려 후 재제출을 **합해 전체 10회차**.
  - 승인·반려·관리자 재지정·대기열 반려는 화면이 본 **`stage`·`round`(재지정은 현재 담당도)를 필수**로 받는다. 빠지면 `invalid`, 다르면 `claim_changed`다. 웹·시험 도우미를 함께 고친다(review 33 F2·I10·I14).
  - 다시 제출·취소 때 이전 개인 배정의 `openAssignments`를 −1 한다. `fromStatus`는 실제 상태를 쓴다(I1·I2).
  - 부장 승인 뒤 변경 안내는 **승인 당시 담당자에게만**, 별도 사건으로 커밋 때 한 번 기록한다. 90일 자동 취소는 청구자에게만 알린다(F3·F6).
  - `lib/mailEvents.ts`의 `dedupeKey`는 기존 사건을 덮어써 `pending`으로 되돌린다(I8). 안내 사건은 같은 트랜잭션에서 `tx.create`로 한 번만 만든다.
  - 지문 작업이 끝난 뒤 청구를 다시 읽어, 회차가 바뀌었거나 취소되었으면 구성원 동기화를 다시 실행한다(I7).
  - 수정 초안에 `linkVersion`·시작 상태(`baseStatus`)를 저장하고 제출 때 비교한다(I5, F4).
  - 임시 위임(§9.14.10 F)과의 경쟁은 review 33 사례 6~9로 확인한다.

### 3.2 1.21 — 첫 화면 문제 신고 (Q68)

- **설계:** §8.4와 **§8.4.1(우선)**, Q68
- **리뷰:** `2026-12-02-codex-design-re-review-34.md`
- **반드시 지킬 것**
  - `report` 초안은 **신고 전용**이다. 청구 기능을 모두 거부하고, `checkOwnDuplicates`에 `new`·`revision` 허용 목록을 둔다.
  - 신고마다 **새 코드**로 확인한다. 기기 기억은 쓰지도 발급하지도 않는다. 확인은 30분 유효.
  - 코드 발송은 청구서 한도를 함께 쓰고, 신고 전용 하위 한도(하루 100, 60초 간격)를 더한다. 이 하위 한도는 `RATE_LIMITS=off`의 영향을 받지 않는다.
  - 접수, 한도 차감, `problemReports` 생성, 사건 생성(`tx.create`), 초안 `submitted` 전이를 **한 트랜잭션**에서 한다. 별도 트랜잭션인 `hitLimits`는 쓰지 않는다.
  - 메일 제목은 `[문제 신고] R-{YYYYMMDD}-{4자리}`로 고정한다. `Reply-To`는 없다. 본문은 텍스트로만 넣고 방향 제어 문자를 제거한다. 원문은 신고 문서에만 둔다.
  - 기기 정보는 **기본 끔**이고 열거형만 받는다(주소·User-Agent 금지).
  - 받는 주소는 운영 프로젝트만 `settings/mail.problemReportTo`이고, 그 밖의 모든 프로젝트는 `MAIL_SANDBOX_TO`다. SMTP 단계에서 다시 확인한다.
  - `cleanupJobs`에 90일 정리 단계를 더한다(§7.5.1 E의 단계 규칙).
  - 담당자 로그인 브라우저에서는 로그아웃시키지 않고 직접 메일 안내를 보여 준다.
  - 17장 운영 점검표에 "신고 메일함 사본 보존 책임자와 기간" 줄이 있는지 확인한다.

### 3.3 1.22 — 응답 속도 개선 (Q69)

- **설계:** §3.2~3.3, §6.5.1, §6.9.1, §6.11.1, §9.15, §13.1~13.3, **§16.1(적용 순서와 되돌리기)**
- **리뷰:** 성능 1차·재리뷰와 `2026-12-02-codex-design-re-review-35.md`
- **§16.1의 순서를 지킨다.** 단계마다 측정하고, 되돌릴 수 있게 배포 단위를 나눈다.
  1. **Hosting 캐시와 rewrite**(H1·H2)
     - `firebase.json`을 바꾼 뒤 **프리뷰 채널**(`firebase hosting:channel:deploy <이름> --project epc-claims-dev`)에서 `curl -I`로 경로별 실제 헤더를 확인한다.
     - 확인할 경로: `/`, `/login`, `/report`, `/claim/view`, `/app/claims/<id>`, 해시 JS·CSS, `/brand`·`/fonts` 파일, 없는 `/assets/x.js`
     - 결과를 기록한 뒤에 개발 서버에 적용한다.
  2. **기준값 계측**(브라우저·서버, §13), **`getMyAccount` 세션당 한 번 통합**(§9.15)
  3. **제출 미리 준비**(별도 스위치, `new` 초안만, 전용 한도, 결과 무시), **첨부 즉시 미리보기**, **자동 읽기 입력 잠금 제거**와 **검토 스냅샷**(35차 F1), **슬롯 반납과 제출 키**(35차 F2), **토큰 화면의 [다시 시도] 우선**(35차 F4)
  4. 그다음 필요할 때만: Worker 보정, 서버 시작 비용 줄이기, Firebase SDK 분리
- 대화형 함수 묶기와 최소 인스턴스는 이번 범위가 아니다(§3.3 조건 충족 시 별도 설계).

### 3.4 남은 운영 작업

1. **1.20 전환 3단계**(§7.5.1 F, `functions/src/jobs/transition.ts`)
   - 개발 서버에서 새 경로가 남은 `queued`·`retry`·`unknown`, 만료 `sending`, 끝나지 않은 이동을 회수하는지 로그로 확인한다.
   - 확인되면 다음 5개를 지운다: `mailWorker`, `resumeRedirectMoves`, `cleanupAuthAccounts`, `cleanupAnonymousUsers`, `expireAdminSetPasswords`(예약)와 `transition.ts`.
   - 배포 때 Cloud Scheduler 작업 5개 삭제에 "예"로 답한다.
2. **로그 기반 경보**(§7.5.1 C): Cloud Monitoring에 로그 기반 알림을 만든다.
   - 필터: `severity=ERROR AND (labels.alert="epc-ops-alert" OR jsonPayload.alert="epc-ops-alert")`
   - 알림 채널은 사용자에게 확인받는다.
3. **개발 시험 계정 비밀번호를 `epc123`으로**: 관리자 화면 [기본 비밀번호로 변경]으로 한다. 관리자 계정은 대상이 아니다. 개발은 `PASSWORD_FORCE_CHANGE=off`라 강제 변경이 없다.

## 4. 작업 방식

- **설계가 먼저다.** 구현하다가 설계에 없는 결정이 필요하거나 설계와 다르게 해야 하면, 코드부터 바꾸지 않는다. 다음 순서를 따른다.
  1. `doc/design.md`에 새 버전으로 적는다. 절 머리에 "N.N 검토 중"을 붙이고 15장에 Q를 추가한다.
  2. `design-changelog.md`에 기록한다.
  3. `doc/history/reviews/YYYY-MM-DD-codex-re-review-N-request.md` 형식으로 리뷰 요청서를 쓰고 사용자에게 알린다. 리뷰는 다른 리뷰어가 한다.
  4. 리뷰 결과가 "X를 고치면 확정 가능"이면 X를 반영하고 재리뷰 없이 확정한다.
  - 예외: **화면 표시만** 바뀌는 변경은 사용자 지시로 리뷰를 생략할 수 있다. 이때도 설계서와 변경 이력에는 적는다.
- **병렬 작업**은 파일 소유를 겹치지 않게 나눈다.
  - 공유 파일(`functions/src/*/index.ts`, `shared/mailTypes.ts`, `mail/templates.ts`, `shared/urls.ts`, 웹 `errorTexts.ts`·`routes.tsx`, `firestore.indexes.json`)은 추가만 하고, 고치기 직전에 다시 읽는다.
  - `firestore.rules`는 한 작업자만 고친다.
  - 에뮬레이터는 작업자마다 다른 칸(slot 0~9)을 쓴다: `scripts/emu-test.sh <slot> <명령>`
- **코드 관례** (기존 코드를 따라 한다)
  - 호출 가능 함수는 `defineCallable`을 쓴다. 담당자 함수는 `requireStaff(req, {...})`로 세션을 확인한다.
    - 재인증: `recentAuthSeconds`
    - 강제 변경 상태 허용: `allowMustChange`
    - 커밋 때 재확인: `recheckStaffInTx`
  - 처리 가능한 사람의 판단은 `accounts/processable.ts` 하나만 쓴다.
  - 주소 예약은 `accounts/addressReservations.ts`를 쓴다. `prepare…Tx`는 읽기만 하고, 반환한 `apply()`는 쓰기만 한다.
  - 메일은 `lib/mailEvents.ts` → 펼치기 → 발송 작업을 거친다. 발송 직전 재확인(`mail/recheck.ts`)과 처리 의도·Cloud Tasks(`lib/tasks.ts`, `mail/intents.ts`)를 쓴다. 코드가 든 메일 종류는 `CODE_TYPES`에 넣는다.
  - 개발 전용 스위치는 `lib/env.ts`의 `DEV_PROJECT_IDS`(정확한 프로젝트 ID)에서만 효력이 있다(`RATE_LIMITS`, `ADMIN_TOTP`, `PASSWORD_FORCE_CHANGE`).
  - 청구자 화면 문구는 `web/src/i18n/ko.ts`·`en.ts` 둘 다에 넣는다. 화면은 `web/src/ui` 부품과 §8.3.6 정렬 규칙(`FilterGrid`/`FormGrid`/`InlineField`/`Stack`, 직접 쓴 폭 금지)을 따른다.
  - 화면 문구는 한국어로 짧고 쉽게 쓴다.

## 5. 시험 (모두 통과해야 배포)

| 단계 | 명령 |
|---|---|
| 타입 검사 | `npm run typecheck` |
| 서버 전체 | `scripts/test-all.sh`(칸별 병렬, 로그는 `.test-logs/`). 일부만 볼 때는 `scripts/emu-test.sh <slot> npm test -w functions -- test/<폴더>` |
| 보안 규칙 | `npm test -w tests/rules`(에뮬레이터 칸 안에서) |
| 웹 단위 | `cd web && npx vitest run` |
| E2E | `scripts/e2e-test.sh` (휴대폰·데스크톱) |
| 화면 정렬 점검 | `scripts/e2e-audit.sh`, `AUDIT_LANG=en scripts/e2e-audit.sh` (위반 0건) |

- 설계 §14의 시험 표와, 각 절 끝의 "시험" 목록을 모두 시험으로 만든다. 리뷰 33의 26개 사례, 34의 I1, 35의 시험 항목도 포함한다.
- 새 화면은 정렬 점검 화면 목록(`tests/e2e/screens/audit*`)에 추가한다. 예: `/report`, 검토 화면, 위임 대화상자.
- **시험을 통과시키려고 보안 검사를 약하게 하지 않는다.** 실패하면 원인을 고치고, 설계와 다르면 4장 절차를 따른다.
- 실기기(iPhone Safari, 카카오톡 인앱, Android Chrome)가 필요한 항목은 사용자에게 확인을 부탁하고 결과를 기록한다.

## 6. 배포 (개발 프로젝트 `epc-claims-dev`만)

1. **인프라**(IAM, 비밀값, API, Cloud Tasks): 새로 필요하면 `scripts/infra/setup-project.cjs`에 추가하고 기본 설정을 다시 실행한다. 이 스크립트는 다시 실행해도 안전하다.
   - 실행 예: `node scripts/infra/setup-project.cjs epc-claims-dev <webAppId>`
   - `webAppId`는 `firebase apps:list WEB --project epc-claims-dev`로 확인한다.
2. **배포 명령**
   - 전체: `scripts/deploy.sh dev`
   - 화면만: `scripts/deploy.sh dev --only hosting`
   - 이 스크립트가 함수·웹을 빌드하고, 개발용 규칙(관리자 2단계 인증 끔) 처리를 한다.
3. 배포 중 `429 Quota exceeded`는 흔하다. CLI 자동 재시도 뒤에도 실패한 함수만 `--only functions:<이름>`으로 다시 배포한다.
4. 함수 배포 뒤 할 일
   - `node scripts/infra/setup-project.cjs epc-claims-dev --bind-eventarc`(이벤트 트리거 호출 권한)를 실행한다.
   - 예약 작업, 작업 큐, 작업 함수의 호출 권한이 맞는지 확인한다.
5. **이행 스크립트**는 항상 `--dry-run` 먼저 실행하고, 결과를 기록한 뒤 실제 실행한다. 지우거나 무효로 하는 건수가 예상과 다르면 멈추고 사용자에게 묻는다.
6. 배포 뒤 확인: 개발 서버에서 새 흐름을 한 번씩 직접 따라가고, 함수 로그에서 오류를 확인한다.
7. **하지 않는 것**
   - 운영 프로젝트에 배포·설정·스크립트 실행
   - 원격 스모크 시험을 운영에 돌리기
   - 운영에서 `OCR_FAKE` 사용
   - 사용자 확인 없는 기존 기능의 위험한 변경(데이터 삭제, 권한 축소 등)

## 7. 보안·개인정보 규칙

- 비밀값(비밀번호, 키, 앱 비밀번호, TOTP, 일회용 링크·코드)은 **출력하지 않는다.** 만들 때도 값을 출력하지 않는 방법(Secret Manager API, 파일 권한 600)을 쓴다. 사용자에게 붙여 달라고 하지 않는다.
- 저장소는 **공개**다. 실명, 개인 연락처, 비밀값을 코드·문서·시험 자료·커밋 메시지에 넣지 않는다. 시험 자료는 합성 값만 쓴다.
- `seed/private/`는 건드리지 않는다(무시 목록).
- 로그·감사 기록·메일 사건에는 설계가 허용한 최소 정보만 남긴다.
- 사용자 계정의 개인 정보를 외부 서비스 요청에 넣지 않는다.

## 8. 커밋

- 기능 단위로 작게 커밋하고 `main`에 푸시한다(지금까지와 같음).
- **자기가 바꾼 파일만** 커밋한다. `git add -A`나 다른 작업이 섞인 파일 통째 커밋은 하지 않는다. 특히 `doc/design.md`는 다른 작업과 겹치기 쉽다.
- 커밋 작성자는 저장소에 설정된 값을 그대로 쓴다.
- 비밀이 든 파일(`.env*`의 비밀값, `.secret.local`, 서비스 계정 키)은 커밋하지 않는다. `functions/.env.<projectId>`에는 공개 설정만 둔다.

## 9. 알려진 함정

- `pkill`과 커밋·배포를 한 명령 줄에 묶으면 함께 종료될 수 있다. 명령을 나눈다.
- 시험 시드의 계정 코드는 3자 이상이어야 한다(`normalizeAccountId`).
- 에뮬레이터의 작업 큐는 `scheduleTime`을 무시하고 바로 실행한다. 운영 Cloud Tasks는 지킨다.
- `index.html`은 캐시되면 옛 화면이 남는다. 1.22 캐시 규칙을 적용하기 전까지 지금 설정(`no-cache`)을 유지한다.
- 익명·커스텀 인증은 차단 함수(`beforeSignIn`)를 거치지 않는다(공식 문서, 개발 로그로 확인).
- 개발 서버는 `RATE_LIMITS=off`, `APP_CHECK_ENFORCE=false`다. 전용 한도(Q68·Q69)는 이 스위치와 무관하게 동작해야 한다.
- 메일은 개발 서버에서 모두 `MAIL_SANDBOX_TO`로만 간다. 받는 사람 규칙을 바꿀 때 이 보호를 깨지 않는다.

## 10. 완료 보고 형식 (사용자에게, 한국어)

1. 버전·Q별로 구현한 것과 설계 절
2. 시험 결과: 서버, 규칙, 웹, E2E, 정렬 점검의 통과 수와 실패 0건
3. 배포 결과: 커밋 해시, 배포한 대상, 실패 후 재배포한 함수, 이행 스크립트 결과
4. 설계와 다르게 한 것(있으면 4장 절차로 처리한 내용)
5. 남은 일과 사용자가 확인할 것(실기기, 운영 전 결정)
