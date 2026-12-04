# 설계 리뷰 결과 (40차) · 직책 로그인 중 지출청구서 제출 (1.24, Q71)

- 리뷰일 · 2026-12-04 PT
- 요청서 · [40차 리뷰 요청](2026-12-04-codex-re-review-40-request.md)
- 대상 · `doc/design.md` 1.24 수정안(커밋 전) §10.3 머리말(3482행), §10.3.1(3541–3547행), §14 시험 표(3787행), §15 Q71(3867행), `design-changelog.md` 1.24 항목
- 확인 범위 · 문서와 로컬 코드만 읽었다. 코드·설계 수정, 테스트·스크립트 실행, 배포, 실제 프로젝트 조회는 하지 않았다(사용자 지시: 기존 검증을 믿고, 실행해야 알 수 있는 내용은 **추정**으로 표시).
- 읽은 코드 · `web/src/lib/{firebase.ts,api.ts,session.tsx,firebaseStorage.ts}`, `web/src/pages/claimant/lib/{anon.ts,upload.ts,local.ts,codes.ts,ocrWarm.ts,useReceiptOcr.ts}`, `web/src/pages/claimant/{ClaimNewPage,ClaimViewPage,ClaimEditPage,ClaimCancelPage,ReportPage}.tsx`, `web/src/pages/claimant/components/{RequestLinks,StaffNotice,EmailVerify,ClaimForm,BlockedNotice}.tsx`, `web/src/pages/claimant/view/ClaimDetail.tsx`, `web/src/pages/payments/ClaimDepositPage.tsx`, `web/src/pages/accounts/{flows.ts,components.tsx,RegisterPages.tsx,SelfResetPages.tsx}`, `web/src/ui/RetryableImport.tsx`, `functions/src/lib/{session.ts,callable.ts}`, `functions/src/accounts/login.ts`(beforeSignIn), `functions/src/claimant/{drafts,view,links,list,slots,problemReport,email}.ts`, `functions/src/payments/deposit.ts`, `functions/src/duplicates/ownCheck.ts`, `functions/src/ocr/{suggest,consent}.ts`, `storage.rules`, `firestore.rules`, `firebase.json`
- 참고한 공개 문서(모두 2026-12-04 열람)
  - Auth 상태 유지: https://firebase.google.com/docs/auth/web/auth-state-persistence — “local” 저장은 같은 출처의 모든 탭에 동기화되고, session·none은 탭별로 분리된다.
  - Auth API 참조: https://firebase.google.com/docs/reference/js/auth.md#getauth — `getAuth`는 앱마다 하나의 Auth 인스턴스를 돌려주고, 저장 방식을 고르려면 `initializeAuth`를 쓴다(`indexedDBLocalPersistence`·`browserLocalPersistence`).
  - 여러 앱: https://firebase.google.com/docs/projects/multiprojects — `initializeApp(config, "이름")`으로 두 번째 앱을 만든다. 같은 프로젝트를 이름만 바꿔 쓰는 경우와 App Check는 문서에 따로 언급이 없다.
  - App Check reCAPTCHA Enterprise: https://firebase.google.com/docs/app-check/web/recaptcha-enterprise-provider — `initializeAppCheck`는 그 앱의 다른 Firebase 서비스를 쓰기 전에 호출한다. 토큰을 새로 받을 때마다 평가 1건이 생기고 무료 한도를 넘으면 과금된다.
  - App Check 디버그: https://firebase.google.com/docs/app-check/web/debug-provider — `self.FIREBASE_APPCHECK_DEBUG_TOKEN`은 App Check 초기화 전에 설정하고, 생성된 토큰은 브라우저에 저장된다. 여러 앱 인스턴스에 같이 적용되는지는 문서에 없다(추정: 전역 값이라 같이 적용).
  - 앱 이름별 Auth 저장 키(`firebase:authUser:<apiKey>:<앱 이름>`)와 IndexedDB 폴링 동기화는 공개 문서에 없고 SDK 동작에 대한 이해에 근거한다(**추정**).

## 1. 요약

**판정: 조건부 확정**

방향은 맞다. 서버 경계는 바꿀 필요가 없다. 청구자 함수는 모두 `requireAnonymous`(`functions/src/lib/session.ts:117–122`)와 초안 UID 검사(`claimant/drafts.ts:70–85`)를 거치고, 직책 함수는 `checkStaffToken`의 password 제공자·내부 이메일 검사(`session.ts:47–59`)를, Firestore 규칙은 같은 검사(`firestore.rules:21–24`)를, Storage 규칙은 경로·토큰·업로드 칸·초안의 UID 일치와 익명 제공자(`storage.rules:55–63`)를 요구한다. Auth는 앱 이름마다 따로 저장되므로 기본 앱의 로그인·로그아웃이 청구자 앱의 익명 사용자를 바꾸지 않는다(추정, 위 참고). 코드에는 이미 같은 프로젝트를 이름만 다른 앱으로 띄우고 App Check까지 붙이는 선례(`web/src/pages/accounts/flows.ts:32–43` `openSideSession`)가 있다.

다만 다음 4건은 구현 전에 §10.3.1 문구를 고쳐야 한다. 고친 문구가 아래 보완 문구와 같으면 재리뷰 없이 확정해도 된다고 본다.

1. **탭 사이 익명 로그인 경쟁과 UID 교체 처리(D1, 중간).** 설계는 “같은 탭” 요청만 줄 세운다. 첫 청구 탭 두 개가 동시에 열리면 익명 사용자가 둘 생기고 local 저장 동기화로 한쪽 탭의 UID가 바뀌어 `draft_not_owned`가 난다.
2. **요청 분류와 “청구 화면은 청구자 앱만” 규칙(D2, 중간).** “입금 확인”은 익명 경로가 아니라 토큰만 쓰는 공개 경로다. 공개·토큰 경로와 App Check를 늘 요구하는 함수가 목록에 없고, 청구 화면에서 기본 앱 `call`/`auth`/`storage`를 쓰지 못하게 막는 규칙이 없다.
3. **배포 전부터 열린 화면의 보장 문구(D3, 중간).** “기존 요청 경로로 제출할 수 있다”는 보장할 수 없다. 옛 화면은 기본 앱을 쓰므로 다른 탭의 직책 로그인에 익명 사용자를 빼앗기고, 배포로 지워진 지연 로딩 파일 때문에 첨부가 실패할 수 있다. “가능하면 마치고, 실패하면 새로고침 뒤 같은 이메일로 글 복원”으로 고쳐야 한다.
4. **등록·자체 재설정이 직책 세션을 끊는다는 한계 명시(D4, 낮음).** 이 두 화면은 기본 앱에서 익명 로그인을 하므로 같은 브라우저의 직책 로그인을 모든 탭에서 끊는다. Q71 범위 밖이면 한계로 적고, 범위 안이면 같은 방식으로 분리한다(사용자 결정).

나머지(I1–I8)는 구현·검증에서 확인할 항목이다.

## 2. 발견 사항

| 번호 | 심각도 | 구분 | 위치(설계 절·코드 경로) | 재현 조건 | 보완 문구·기대 결과 |
|---|---|---|---|---|---|
| D1 | 중간 | 구현 전 설계 수정 | §10.3.1 “인증 연결”(3544행) “같은 탭의 요청은 진행 중인 작업을 기다린다”. `web/src/pages/claimant/lib/anon.ts:9–16` `ensureAnonymous`(`authStateReady` → 없으면 `signInAnonymously`). 서버 `claimant/drafts.ts:73` `draft_not_owned`, `storage.rules:55–63`. 화면 `ClaimNewPage.tsx:51` `isLost`는 `draft_not_owned`를 다루지 않는다. | 청구자 앱에 사용자가 없는 브라우저에서 `/claim/new` 탭 두 개를 거의 동시에 연다(카톡 링크 두 번 누름, 직책이 청구 링크를 새 탭으로 두 번 엶). 두 탭 모두 사용자가 없다고 보고 각각 익명 로그인 → UID A, B 생성. local 저장은 탭 사이에 동기화되므로(공식 문서) 두 탭이 마지막에 저장된 B로 맞춰진다(추정). 탭 1의 초안은 A 소유라 이후 이메일 코드·업로드 칸·제출이 `draft_not_owned`, Storage 전송은 경로 UID 불일치로 거부된다. 지금 기본 앱에서도 같은 경쟁이 있으나 Q71이 “여러 탭 사용”을 정식 흐름으로 만든다. | “청구자 앱의 첫 익명 로그인은 탭 사이에서도 하나만 한다. 고정 이름의 Web Locks(`navigator.locks.request`) 안에서 `authStateReady` → `currentUser` 재확인 → 없을 때만 `signInAnonymously`를 한다. Web Locks가 없으면 로그인 뒤 잠시 기다려 `currentUser`를 다시 읽고 그 UID를 쓴다. 각 화면은 초안을 준비할 때의 UID를 기억한다. 청구자 Auth의 UID가 바뀌거나 없어지면 그 초안으로 더 요청하지 않고 ‘세션이 바뀌어 다시 준비합니다’ 상태로 간다. 이때 글은 기기 임시 저장으로 같은 이메일 확인 뒤 복원하고, 파일은 다시 첨부한다. 청구 화면은 청구자 앱에서 로그아웃하지 않는다.” 기대 결과: 두 탭이 같은 UID 하나로 각자 초안을 만들고 둘 다 제출된다. UID가 바뀌는 드문 경우에도 알 수 없는 오류 대신 안내가 나온다. |
| D2 | 중간 | 구현 전 설계 수정 | §10.3.1 “적용 경로”(3545행) “…입금 확인 및 문제 신고의 익명 요청 경로”. 실제 토큰·공개 함수: `payments/deposit.ts:56,131`(`getDepositInfo`·`confirmDeposit`, 인증 없음), `claimant/view.ts:47`(`getMyClaim`), `view.ts:111–`(`getMyReceiptUrl` 토큰 경로), `codes/publicCodes.ts:61`(`getPublicCodes`), `claimant/email.ts:249`(`forgetDevice`). App Check를 늘 요구: `ocr/suggest.ts:510`, `ocr/consent.ts:76`, `duplicates/ownCheck.ts:107`, 운영의 문제 신고 `lib/problemReportPolicy.ts:9`. 클라이언트는 모두 `web/src/lib/api.ts:3`의 기본 `functions`와 `lib/firebaseStorage.ts:6`의 기본 `storage`를 쓴다. | ① 구현 때 `ensureAnonymous`만 청구자 앱으로 바꾸고 `call`이 기본 앱에 남으면: 직책 로그인 중엔 직책 토큰이 가서 `anonymous_required`. 직책이 없는 사람도 기본 앱에 예전 익명 사용자 A가 남아 있으면 초안은 A로 만들어지고 Storage 전송은 청구자 앱 UID B라 권한 거부. ② 청구자 앱 App Check를 `getFunctions` 이후에 초기화하면 첫 OCR·본인 중복 검사·신고가 App Check 없이 거부될 수 있다(공식 문서: 다른 서비스보다 먼저 초기화). ③ 설계가 입금 확인을 익명 경로로 적어, 구현자가 입금 화면에 불필요한 익명 로그인을 넣거나 빠뜨린 경로를 못 찾는다. | “청구 화면(새 청구·내 청구·링크 재발급·조회·수정·취소·입금 확인·문제 신고)의 모든 함수 호출과 Storage 전송은 청구자 앱 하나의 클라이언트로 보낸다. 그 클라이언트는 앱 초기화 직후 App Check를 먼저 붙인 뒤 Auth·Functions·Storage를 만든다. 요청은 두 종류다. (가) 익명 필요: `createDraft`, 이메일 코드·확인, `setDraftPublicDevice`, `getClaimantPrefill`, `checkClaimantEligibility`, `listMyClaims`, `requestClaimLinks`, `startClaimRevision`·`getClaimForEdit`·`resubmitClaim`·`updateRevisionFiles`, `startClaimCancel`·`cancelClaim`, 업로드 칸 발급·반납·상태, `checkDraftDuplicates`·`checkOwnDuplicates`, 자동 읽기와 동의, `submitClaim`(warm 포함), 문제 신고 2개, 초안 경로의 `getMyReceiptUrl`. 이들은 익명 준비가 끝난 뒤 보낸다. (나) 토큰·공개: `getPublicCodes`, `getMyClaim`, 토큰 경로의 `getMyReceiptUrl`, `getDepositInfo`·`confirmDeposit`, `forgetDevice`. 이들은 익명 준비를 기다리지 않는다. 청구 화면 모듈(`pages/claimant/**`, `pages/payments/ClaimDepositPage.tsx`)은 기본 앱의 `lib/api`·`lib/firebase`·`lib/firebaseStorage`를 가져오지 못하게 정적 검사(가져오기 금지 규칙 또는 단위 시험)로 막는다.” 기대 결과: 청구 화면 요청 어디에도 직책 토큰이나 기본 앱 익명 UID가 실리지 않는다. |
| D3 | 중간 | 구현 전 설계 수정 | §10.3.1 “배포 전부터 작성하던 청구”(3547행) “이미 열린 화면은 같은 익명 UID를 계속 보유하고 초안이 유효한 동안 기존 요청 경로로 제출할 수 있다”. 옛 화면은 기본 앱 사용(`anon.ts:5`, `api.ts:3`). 첨부 SDK는 첫 업로드 때 지연 로딩(`upload.ts:60`). Hosting은 새 배포에 새 파일만 둔다(`firebase.json` hosting, `/assets/**` no-cache). 익명 정리는 30일·열린 초안 없음(§7.5 3608행, `accounts/cleanup.ts:207–`). | ① 옛 화면에서 작성·첨부 중에 같은 브라우저 다른 탭에서 새 화면으로 직책 로그인 → 기본 앱 local 저장이 탭 사이에 동기화되어 옛 탭의 사용자가 직책으로 바뀐다 → 옛 탭의 다음 요청은 `anonymous_required`, 익명 UID A는 그 브라우저에서 영구히 사라진다(추정). ② 옛 화면이 배포 뒤 처음으로 첨부를 하면 옛 해시의 `firebaseStorage` 조각 파일을 못 받아 업로드 실패(추정, 이미 한 번 첨부했다면 메모리에 있어 계속됨). ③ 옛 탭이 새로고침되면 새 화면이 청구자 앱으로 새 UID B를 만든다. | “배포 전부터 열린 화면은 기존 UID와 요청 경로로 마칠 수 있으면 마친다. 다른 탭의 직책 로그인·로그아웃, 배포로 바뀐 화면 파일 때문에 실패하면 새로고침하도록 안내하고, 새로고침 뒤에는 청구자 앱의 새 익명 세션에서 §8.1대로 같은 이메일 확인 뒤 기기 임시 저장의 글을 복원하고 파일은 다시 첨부한다. 새 청구자 앱은 기본 앱의 예전 익명 사용자를 읽거나 넘겨받지 않는다. 예전 UID의 초안은 만료되고, 업로드 칸·파일은 기존 초안 정리로, 익명 사용자는 30일 정리로 지운다. 배포는 사용이 적은 시간에 한다.” 기대 결과: 옛 화면 실패가 “새로고침 → 같은 이메일 → 글 복원”으로 이어지고, 이전 UID의 초안·첨부에 새 UID가 접근하지 않는다. |
| D4 | 낮음 | 구현 전 설계 수정(명시) | §10.3.1 “적용 경로” 끝 “직책 로그인·등록·복구와 별도 자격 증명 작업은 기존 경로를 사용한다”. `pages/accounts/RegisterPages.tsx:44–49`(직책 세션이면 `signInAnonymously(auth)`로 교체), `SelfResetPages.tsx:38–44`(주석 “A signed-in staff session is replaced”), 완료 때 `signOut(auth)`(`RegisterPages.tsx:106`, `SelfResetPages.tsx:91`). 서버는 `accounts/registration.ts:188,244,297`, `selfReset.ts:143,227,290`에서 익명 필요. | 관리자가 탭 A에 로그인한 채 탭 B에서 등록 링크(다른 계정)나 비밀번호 재설정 화면을 연다 → 기본 앱 사용자가 익명으로 바뀌어 탭 A도 로그아웃된다. Q71 사용자 기대(“로그인 상태와 관계없이 다른 탭에서”)와 다르게 보일 수 있다. 자격 증명 전용 작업(`openSideSession`, 메모리 저장)은 기본 세션을 건드리지 않아 문제없다. | 둘 중 하나를 설계에 적는다. (가) “등록·자체 재설정 화면은 Q71 범위 밖이다. 이 화면을 열면 같은 브라우저의 직책 로그인이 끊긴다”고 한계로 적고 화면에 미리 알린다. (나) 청구자와 같은 방식으로 별도 이름의 앱(메모리 또는 탭 단위 저장)을 쓴다. 어느 쪽이든 사용자 결정으로 남긴다. 기대 결과: 문서와 실제 동작이 같다. |
| I1 | 중간 | 구현·검증 확인 | `web/src/lib/firebase.ts:36–51`, `lib/firebaseStorage.ts:7`, `accounts/flows.ts:32–43` | 청구자 앱에서 Auth·Functions·Storage 중 하나라도 에뮬레이터 연결을 빠뜨리면 실제 개발 프로젝트 Auth 토큰이 에뮬레이터 함수로 가거나 반대가 되어 시험이 엉뚱하게 실패·통과한다. 디버그 토큰 전역값은 `firebase.ts:48`에서 기본 앱 App Check 초기화 직전에만 설정된다. | 청구자 앱도 세 서비스 모두 에뮬레이터에 연결한다. 디버그 토큰 전역값은 어느 앱의 `initializeAppCheck`보다 먼저 설정되게 공통 모듈로 옮긴다. 청구자 Auth는 새로고침에도 남아야 하므로 `openSideSession`의 메모리 저장이 아니라 `initializeAuth(앱, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] })`로 만든다(팝업 해석기 불필요). 기존 사용자 저장 키가 앱 이름별로 분리되는지는 에뮬레이터에서 확인한다(추정). |
| I2 | 낮음 | 구현·검증 확인 | `web/src/App.tsx:63`(`SessionProvider`가 모든 경로를 감쌈) → `lib/session.tsx:6` → `lib/firebase.ts:50` | 청구 탭에서도 기본 앱 App Check가 초기화되어, 청구자 앱 App Check와 합쳐 탭마다 reCAPTCHA Enterprise 평가가 두 배가 된다(추정). 토큰 갱신(약 30분마다)도 두 배. | 교회 규모에서 무료 한도 안인지 개발 지표로 확인한다. 줄이려면 청구 경로에서는 기본 앱 App Check 초기화를 미룬다. 직책 상태 확인(`getMyAccount`)이 청구 탭에서 불필요하게 불리는지도 확인한다. |
| I3 | 중간 | 구현·검증 확인 | `anon.ts:7,13,27,113`(`StaffSessionError`, `"staff"` 단계), `components/StaffNotice.tsx:11`(`signOut(auth)` 후 새로고침), `ClaimNewPage.tsx:348`, `ClaimEditPage.tsx:138,251`, `ClaimCancelPage.tsx:54`, `ClaimViewPage.tsx:99`, `RequestLinks.tsx:48`, `ReportPage.tsx:122` | 하나라도 남으면 직책 로그인 중 청구 화면이 여전히 직책 로그아웃을 요구하거나, 그 버튼이 직책 세션을 끊는다. | 직책 안내와 그 로그아웃 버튼을 모두 없앤다. 청구 화면 어디에서도 기본 앱 `signOut`을 부르지 않는지 검색 시험을 둔다. |
| I4 | 낮음 | 구현·검증 확인 | `anon.ts:9–16`, `local.ts:18–33`(저장 실패를 조용히 무시) | IndexedDB·localStorage가 막힌 브라우저(일부 사생활 보호 모드, 일부 앱 안 브라우저)에서는 Auth가 메모리 저장으로 내려간다(추정). 새로고침하면 새 UID·새 초안이 되고 글 임시 저장도 안 된다. 사파리의 스크립트 저장소 7일 삭제 정책이 적용되면 7일 넘게 방문하지 않은 기기의 익명 UID·임시 저장 글·기기 기억이 사라진다(추정). | 이 경우에도 첫 화면은 “준비 중 → 오류 → 다시 시도”로 끝나고, 같은 탭 안에서는 제출까지 된다. 새로고침 뒤 글이 없을 수 있다는 점을 §8.1에 적는다. 카톡 안 브라우저와 사파리는 저장소가 서로 달라 “사파리에서 직책 로그인, 카톡에서 청구”는 원래부터 충돌이 없다. 같은 출처라 저장소 분할(제3자 분할)의 영향은 없다. |
| I5 | 낮음 | 구현·검증 확인 | `local.ts:10,62–64`(`epc.claim.form.v3` 키 하나) | 두 청구 탭에서 서로 다른 이메일로 쓰면 나중에 저장한 탭이 앞 탭의 임시 저장 글을 덮는다. 기존부터 있던 동작이나 Q71로 여러 탭 사용이 늘 수 있다. | 그대로 두면 “기기 임시 저장은 브라우저에 마지막으로 쓴 글 하나”로 §8.1에 적는다. 바꾸려면 이메일별 키로 나눈다(7일 만료·같은 이메일 확인 조건은 유지). |
| I6 | 낮음 | 구현·검증 확인 | §10.3 공용 기기, `local.ts:101–106`(`wipeAll`), §10.3.1 “권한과 개인정보” | 교회 사무실 공용 PC에서 전에는 직책 로그인이 익명 사용자를 바꿨지만, 이제 청구자 익명 사용자가 직책 로그아웃 뒤에도 계속 남는다. 서버는 초안마다 이메일 확인을 요구하고 새 화면은 새 초안을 만들므로 이전 청구 내용 노출 경로는 찾지 못했다. 같은 UID의 요청 한도는 다음 사람과 공유된다. | “공용 기기”로 제출을 마치면 청구자 앱에서 로그아웃(다음 방문은 새 익명 UID)할지 결정한다. 선택 사항. |
| I7 | 중간 | 구현·검증 확인 | 서버 경계(변경 없음): `session.ts:47–59,117–122`, `drafts.ts:70–90`, `firestore.rules:21–24`, `storage.rules:55–67`, `accounts/login.ts:154–169`(beforeSignIn: 익명 통과, password는 내부 이메일·`active`만) | 서버는 앱 이름을 구분하지 못하고 토큰의 제공자·UID만 본다. 그래서 Q71로 서버를 바꿀 필요는 없지만, 클라이언트가 잘못된 앱을 써도 서버 거부로만 드러난다. | 에뮬레이터에서 ① 직책 토큰으로 D2 (가) 목록 전부 → `anonymous_required` ② 익명 토큰으로 직책 함수·Firestore 직책 문서 → 거부 ③ 다른 익명 UID로 `uploads/{다른 UID}/…` 생성·기존 파일 읽기, 다른 UID의 초안으로 `createUploadSlot`·`getMyReceiptUrl(draftId)` → 거부를 확인한다. 기존 Vitest가 대부분 다루면 그 시험 이름을 §14에 연결한다. |
| I8 | 낮음 | 구현·검증 확인 | `lib/session.tsx:68–76`, `RegisterPages.tsx:45` | 배포 뒤에도 기본 앱에는 예전 청구자 익명 사용자가 남는다. 직책 세션은 이를 “직책 아님”으로 처리하고, 등록·재설정 화면은 이를 재사용한다. 해는 없으나 시험 기대값에 넣어야 한다. | “기본 앱에 예전 익명 사용자가 있는 상태에서 직책 로그인·등록·재설정·청구가 모두 정상”을 시험 항목에 넣는다. |

## 3. 항목별 답변

### 항목 1. 세션 독립성

- **첫 방문.** 청구자 앱을 처음 쓰는 탭은 `authStateReady` 뒤 익명 로그인을 한다. 기본 앱의 직책 사용자와 저장 키가 앱 이름으로 나뉘므로 직책 로그인은 그대로다(추정, I1에서 확인). 지금 코드가 직책 로그인을 보면 멈추는 지점(`anon.ts:13`)과 안내(`StaffNotice`)를 없애야 한다(I3).
- **새로고침.** 청구자 Auth를 local 저장(IndexedDB)으로 만들면 같은 익명 UID가 복원된다. 새 청구 화면은 화면마다 새 `prepareRequestId`로 새 초안을 만들므로(`ClaimNewPage.tsx:116–131`, `drafts.ts:186–`) 이전 초안의 첨부는 다시 붙여야 하고, 글은 같은 이메일 확인 뒤 복원된다(`ClaimNewPage.tsx:200–205`). 기존 설계와 같다.
- **로그아웃·계정 교체.** 직책 로그아웃은 `signOut(기본 auth)`(`session.tsx:137–143`, `MePage.tsx:429`, `MustChangePage.tsx:175`)라 청구자 앱 사용자를 건드리지 않는다. 다른 직책으로 바꿔 로그인해도 마찬가지다(추정, 시험 필요). 반대로 청구 화면은 로그아웃 기능이 없다. 이를 그대로 유지하고(D1 문구) “화면 초기화”는 화면 상태만 지우는 것으로 한다.
- **첫 청구 탭 두 개 동시.** 경쟁으로 익명 사용자가 둘 생겨 한 탭의 초안 소유권이 어긋날 수 있다(D1). 탭 사이 잠금과 UID 변경 감지를 설계에 넣어야 한다.
- **저장소 제한.** 메모리 저장으로 내려가면 그 탭 안에서는 동작하지만 새로고침에 UID·글이 사라진다(I4, 추정). 재시도 안내는 기존 준비 단계(`anon.ts` 5초·20초·오류)를 그대로 쓴다.
- **등록·복구·자격 증명 전용.** 자격 증명 작업은 이미 메모리 저장의 별도 앱이라 무관하다. 등록과 자체 재설정은 기본 앱 익명 로그인으로 직책 세션을 끊는다(D4). 이 동작을 한계로 적을지 분리할지 정해야 한다. beforeSignIn은 익명을 통과시키므로 앱이 늘어나도 영향이 없다.

### 항목 2. 요청별 인증과 권한

- **기본 앱이 남는 경로(현재 코드 기준).** 청구 화면의 모든 함수 호출은 `lib/api.ts`의 기본 `functions`를, 실제 파일 전송은 `lib/firebaseStorage.ts`의 기본 `storage`를, 익명 준비는 기본 `auth`를 쓴다. 해당 파일은 `ClaimNewPage`·`ClaimViewPage`·`ClaimEditPage`·`ClaimCancelPage`·`ReportPage`, `components/{RequestLinks,EmailVerify,ClaimForm,BlockedNotice,ReceiptCard}`, `view/ClaimDetail.tsx`, `lib/{codes,ocrWarm,useReceiptOcr,upload}.ts`, `payments/ClaimDepositPage.tsx`이다. 하나라도 빠지면 D2 ①처럼 실패하므로 정적 검사로 막아야 한다.
- **준비 순서.** 분류 목록(`codes.ts:35`)은 화면을 열 때 바로 부르고 인증이 필요 없다. 자동 읽기 깨우기(`ocrWarm.ts:12`)와 제출 깨우기(`ClaimNewPage.tsx:409`)는 초안이 생긴 뒤에만 부르므로 익명 준비 뒤라는 순서가 이미 지켜진다. 업로드 칸 발급(`upload.ts:44`)과 Storage 전송(`upload.ts:75`)은 같은 청구자 앱의 Functions·Storage를 써야 경로 UID(`storage.rules:57`)가 맞는다.
- **App Check.** 자동 읽기·동의·본인 중복 검사는 늘, 문제 신고는 운영에서 App Check를 요구한다. 청구자 앱 App Check는 그 앱의 Auth·Functions·Storage보다 먼저 초기화한다(D2, 공식 문서). Storage 규칙은 App Check를 검사하지 않으며 Storage App Check 강제 여부는 콘솔 설정이라 코드로 확인할 수 없다(추정: 꺼져 있음).
- **거부 확인.** 직책 토큰 → 청구자 함수: `requireAnonymous`가 `anonymous_required`로 거부(`session.ts:120`). 토큰·공개 함수는 원래 인증과 무관하다. 익명 토큰 → 직책 함수·규칙: password 제공자 검사로 거부(`session.ts:50`, `firestore.rules:22`). 다른 익명 UID → 첨부: 클라이언트 읽기 규칙이 아예 없고(`storage.rules:66–68`), 생성은 경로·토큰·칸·초안 UID가 모두 같아야 하며, 열람은 함수가 서명 URL을 줄 때 토큰 또는 초안 소유를 확인한다(`view.ts:111–135`). Q71로 바뀌는 서버 코드는 없다(I7).

### 항목 3. 기존 작성 복원

- **기존 UID로 마치는 조건.** 옛 화면을 새로고침하지 않고, 다른 탭에서 기본 앱 사용자를 바꾸지 않고(직책 로그인·로그아웃·등록·재설정), 필요한 화면 파일을 이미 받았으며, 초안이 만료되지 않은 경우에만 마칠 수 있다. 설계 문구는 이를 보장하는 것처럼 읽히므로 D3대로 고친다.
- **재접속 복원 범위.** 글은 `epc.claim.form.v3`(7일, 이메일 키, 자동 읽기 값 제외)에서 같은 이메일 확인 뒤 복원된다(`local.ts:62–79`). 파일은 저장하지 않으므로 다시 첨부한다. 기기 기억(`epc.claim.devices.v1`)과 서버 `verifiedDevices`는 UID가 아니라 이메일·비밀값에 묶여 있어(`claimant/types.ts:113–120`) 새 UID에서도 같은 조건으로 동작한다. 조회·수정·취소·입금 링크는 토큰 기반이라 UID와 무관하게 다시 열린다(수정·취소는 새 UID로 새 초안을 만들고 늘 새 코드).
- **접근 불가 확인.** 다른 이메일: `loadFormText`가 이메일 키가 다르면 돌려주지 않는다(`local.ts:78`). 공용 기기: 저장하지 않고 지운다(`ClaimNewPage.tsx:158–161,181`). 만료: 7일 지나면 지운다(`local.ts:74–77`). 사라진 UID: 서버 초안·업로드 칸·Storage 경로가 모두 UID에 묶여 새 UID로는 접근할 수 없고, 넘겨주는 경로도 없다. 다만 공용 기기 모드에서 익명 UID 자체는 남는다(I6).

### 항목 4. 개발 검증 계획

제안된 계획(같은 Playwright 컨텍스트 두 탭, 네 직책, 양방향 로그아웃·재로그인·새로고침, Emulator 경계, 실기기)은 기본 흐름에는 충분하다. 다음이 빠져 있어 아래 4절을 더한다. ① 첫 청구 탭 두 개 동시 열기(D1) ② 옛 화면(배포 전 빌드)에서 새 화면으로 넘어가는 시험(D3) ③ 요청마다 실린 토큰의 제공자·UID 확인과 기본 앱 사용 금지 정적 검사(D2) ④ 등록·재설정과 직책 세션(D4) ⑤ 저장소 제한 브라우저 ⑥ App Check 강제 상태에서 청구자 앱만으로 OCR·본인 중복·신고 ⑦ 기본 앱에 예전 익명 사용자가 남은 상태.

## 4. 추가 검증 목록

1. **두 탭 동시 첫 방문(D1).** 청구자 앱 사용자가 없는 새 컨텍스트에서 `/claim/new` 탭 두 개를 동시에 열고(지연 주입 포함) 두 탭의 익명 UID가 같은지, 두 초안 모두 이메일 확인·첨부·제출되는지 본다. 강제로 UID를 바꿨을 때 “다시 준비” 안내와 같은 이메일 확인 뒤 글 복원을 본다.
2. **요청 토큰 검사(D2).** Playwright에서 청구 화면이 보내는 모든 callable 요청의 `Authorization` ID 토큰을 풀어 `sign_in_provider == anonymous`이고 UID가 Storage 업로드 경로의 UID와 같은지, 직책 탭 요청은 password 제공자인지 확인한다. 토큰·공개 함수는 익명 준비 전에도 성공하는지 본다.
3. **정적 검사(D2).** `pages/claimant/**`, `pages/payments/ClaimDepositPage.tsx`가 `lib/api`·`lib/firebase`·`lib/firebaseStorage`(기본 앱)를 가져오지 않고, 기본 앱 `signOut`을 부르지 않는지 단위 시험이나 가져오기 금지 규칙으로 확인한다(I3).
4. **배포 전환(D3).** 에뮬레이터 Hosting에 현재 빌드를 띄워 기본 앱 익명으로 작성·첨부 중인 탭을 둔 채 새 빌드로 바꾸고, ① 다른 탭에서 직책 로그인 ② 옛 탭의 첫 첨부 ③ 옛 탭 새로고침 순으로 안내·글 복원·파일 재첨부를 확인한다. 옛 UID 초안에 새 UID로 접근이 거부되는지도 본다.
5. **직책 세션 쪽 영향.** 청구 작성 중 직책 탭에서 로그아웃 → 다른 직책으로 로그인 → 비밀번호 강제 변경 화면(`mustChange`) → 관리자 TOTP 로그인을 차례로 하고, 청구 탭의 업로드 진행·제출이 끊기지 않는지 본다. 같은 탭에서 직책 화면 → `/claim/new` → 뒤로 가기 때 직책 세션과 `SessionProvider` 상태가 유지되는지 본다.
6. **등록·자체 재설정(D4).** 직책 로그인 중 다른 탭에서 등록 링크·비밀번호 재설정을 열 때 설계에 적은 대로(끊김 안내 또는 분리) 동작하는지 본다.
7. **기본 앱에 예전 익명 사용자가 있는 상태(I8).** 미리 기본 앱 익명 로그인을 만든 컨텍스트에서 청구·직책 로그인·등록을 각각 해 본다.
8. **에뮬레이터 연결·App Check(I1·I2).** 청구자 앱의 Auth·Functions·Storage가 모두 에뮬레이터로 가는지 네트워크 기록으로 확인한다. 개발 호스트에서 `APP_CHECK_ENFORCE=true`(또는 늘 강제인 OCR·본인 중복)로 청구자 앱만으로 성공하는지, 디버그 토큰이 두 앱에 모두 적용되는지, 탭당 App Check 토큰 발급 수(평가 수)를 지표로 본다.
9. **저장소 제한(I4).** 데스크톱 사파리·파이어폭스 사생활 보호 모드, 저장소를 막은 Chrome 컨텍스트에서 첫 화면 준비·제출과 새로고침 뒤 동작(새 UID, 글 없음 안내)을 본다.
10. **공용 기기와 임시 저장(I5·I6).** 두 탭에서 다른 이메일로 쓸 때의 임시 저장 결과, 공용 기기 체크 후 직책 로그아웃·다음 사람 방문 때 이전 글·초안이 보이지 않는지 본다.
11. **실기기.** 아이폰 사파리·카톡 안 브라우저, 안드로이드 Chrome·카톡 안 브라우저(§14 실기기 표와 맞춤)에서 직책 로그인 탭과 청구 탭을 함께 열어 사진 첨부·제출, 그리고 한 시간 넘게 둔 뒤(App Check 토큰 갱신) 제출을 확인한다.
12. **서버 경계(I7).** 에뮬레이터에서 직책 토큰 → D2 (가) 함수 전부, 익명 토큰 → 직책 함수·규칙, 다른 익명 UID → 업로드 생성·업로드 칸·초안 경로 영수증 URL이 모두 거부되는지 확인하고, 기존 Vitest 시험 이름을 §14 표에 연결한다.
