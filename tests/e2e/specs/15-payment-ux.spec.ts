import { expect, test, type Page, type Route } from "@playwright/test";
import { ACCOUNTS } from "../helpers/accounts";
import { login } from "../helpers/staff";

const pending = {
  key: "synthetic-group",
  payeeNameEn: "SYNTHETIC PAYEE",
  delivery: "pickup",
  address: "",
  claimantEmail: "synthetic@example.com",
  totalCents: 7425,
  claims: [{
    claimId: "synthetic-claim", claimNo: "2026-9999", round: 1, totalCents: 7425,
    committeeName: "시험 위원회", departmentName: "시험 부서", claimantNameKo: "합성 시험",
    submittedAt: null, blockedByVoid: [],
  }],
};
const sent = {
  paymentId: "synthetic-payment", status: "sent", checkNumber: "3344",
  claimIds: ["synthetic-claim"], claimNos: ["2026-9999"], payeeNameEn: "SYNTHETIC PAYEE", delivery: "pickup",
  address: "", totalCents: 7425, sentOn: "2026-07-02", issuedDate: "2026-07-02", daysSinceSent: 16,
  claimantEmailKey: "", sentByName: null, memo: "", remindersSent: 0, nextReminderOn: null,
  blocksNewClaimsFrom: "2026-08-01", overdue: false, deposited: null, void: null,
};

function onCall(page: Page, name: string, handler: (route: Route) => Promise<void>) {
  return page.route(`**/${name}`, (route) => route.request().method() === "POST" ? handler(route) : route.continue());
}

const result = (route: Route, data: object) => route.fulfill({ json: { result: data } });
const unavailable = (route: Route) => route.fulfill({
  status: 503, json: { error: { status: "UNAVAILABLE", message: "TEST_UNAVAILABLE" } },
});

test("발송 응답이 유실되면 양식을 동결하고 원래 요청을 그대로 다시 보낸다", async ({ page }, info) => {
  let latest = pending;
  let listFailed = false;
  await onCall(page, "listCheckPendingClaims", (route) => listFailed ? unavailable(route) : result(route, { groups: [latest] }));
  await onCall(page, "listPayments", (route) => result(route, { payments: [] }));
  const requests: object[] = [];
  await onCall(page, "sendPayment", async (route) => {
    requests.push(route.request().postDataJSON().data);
    if (requests.length === 1) await unavailable(route);
    else await result(route, { checkNumber: "3344" });
  });
  await login(page, ACCOUNTS.finance);
  await page.goto("/finance/payments");
  const claim = page.getByRole("checkbox", { name: /2026-9999/ });
  await claim.check();
  if (info.project.name === "phone") {
    await page.getByRole("button", { name: "발송 정보 입력" }).click();
    await expect(page.getByRole("heading", { name: "수표 발송", exact: true })).toBeFocused();
  }
  await page.getByLabel("수표 번호").fill("3344");
  await page.getByLabel("수표에 쓴 금액 (확인)").fill("74.25");

  listFailed = true;
  await page.getByRole("button", { name: "새로 고침" }).click();
  await expect(page.getByText("최신 목록을 가져오지 못했습니다.", { exact: false })).toBeVisible();
  await expect(claim).toBeChecked();
  await expect(page.getByRole("button", { name: /수표 발송 \(/ })).toBeDisabled();
  listFailed = false;
  latest = { ...latest, claims: [{ ...latest.claims[0], round: 2 }] };
  await page.getByRole("button", { name: "다시 시도", exact: true }).click();
  await expect(page.getByRole("button", { name: "변경된 청구 확인" })).toBeVisible();
  await page.getByRole("button", { name: "변경된 청구 확인" }).click();
  await page.getByLabel("수표 번호").fill("3344");
  await page.getByLabel("수표에 쓴 금액 (확인)").fill("74.25");

  await page.getByRole("button", { name: /수표 발송 \(/ }).click();
  await expect(page.getByText("발송 결과를 확인하지 못했습니다.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("수표 번호")).toBeDisabled();
  await expect(claim).toBeDisabled();
  await page.getByRole("button", { name: "발송 결과 다시 확인" }).click();
  await page.getByRole("button", { name: "같은 요청 다시 보내기" }).click();
  await expect(page.getByText(/수표 3344번을 발송 처리했습니다/)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
});

test("무효 대화상자는 안전한 위치에 초점을 두고, 수표 기록 누락을 성공으로 처리하지 않는다", async ({ page }) => {
  let visible = true;
  let voidRequests = 0;
  await onCall(page, "listCheckPendingClaims", (route) => result(route, { groups: [] }));
  await onCall(page, "listPayments", (route) => result(route, { payments: visible ? [sent] : [] }));
  await onCall(page, "voidPayment", async (route) => {
    voidRequests++;
    await unavailable(route);
  });
  await login(page, ACCOUNTS.finance);
  await page.goto("/finance/payments");
  const pendingTab = page.getByRole("tab", { name: "수표 발송 대기" });
  const sentTab = page.getByRole("tab", { name: "입금 대기·기록" });
  await pendingTab.focus();
  await pendingTab.press("ArrowRight");
  await expect(sentTab).toBeFocused();
  await expect(sentTab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "수표 무효", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "수표 무효" });
  await expect(dialog.getByRole("button", { name: "닫기" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await dialog.getByLabel(/무효 사유/).fill("합성 검증을 위한 수표 무효 사유");
  await dialog.getByRole("radio", { name: "확인 중" }).check();
  await dialog.getByRole("button", { name: "수표 무효", exact: true }).click();
  visible = false;
  await dialog.getByRole("button", { name: "처리 결과 다시 확인" }).click();
  await expect(dialog.getByText(/최신 목록에서 이 수표의 처리 결과를 확인하지 못했습니다/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "수표 무효", exact: true })).toHaveCount(0);
  expect(voidRequests).toBe(1);
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(page.getByRole("heading", { name: "입금 대기 (0장)" })).toBeFocused();
});

test("입금이 끝나면 먼저 시작한 발송 목록 조회와 별개로 새 목록을 가져온다", async ({ page }) => {
  let releaseOld!: () => void;
  const oldRequest = new Promise<void>((resolve) => { releaseOld = resolve; });
  let pendingReads = 0;
  let deposited = false;

  await onCall(page, "listCheckPendingClaims", async (route) => {
    if (++pendingReads === 1) {
      await oldRequest;
      return result(route, { groups: [pending] });
    }
    return result(route, { groups: [{ ...pending, payeeNameEn: "UPDATED PAYEE" }] });
  });
  await onCall(page, "listPayments", (route) => result(route, { payments: [{ ...sent, status: deposited ? "deposited" : "sent" }] }));
  await onCall(page, "financeConfirmDeposit", (route) => {
    deposited = true;
    return result(route, {});
  });

  try {
    await login(page, ACCOUNTS.finance);
    await page.goto("/finance/payments");
    await expect.poll(() => pendingReads).toBe(1);
    await page.getByRole("tab", { name: "입금 대기·기록" }).click();
    await page.getByRole("button", { name: "대리 입금 완료" }).click();
    const dialog = page.getByRole("dialog", { name: "대리 입금 완료" });
    await dialog.getByLabel("은행 결제 확인 메모 (필수)").fill("합성 검증을 위한 입금 완료 기록");
    await dialog.getByRole("button", { name: "대리 입금 완료" }).click();
    await expect.poll(() => pendingReads).toBe(2);
    releaseOld();
    await page.getByRole("tab", { name: "수표 발송 대기" }).click();
    await expect(page.getByText("UPDATED PAYEE", { exact: true })).toBeVisible();
  } finally {
    releaseOld();
  }
});
