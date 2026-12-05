import { expect, test } from "@playwright/test";
import { COMMITTEE } from "../helpers/accounts";
import { clearRateLimits } from "../helpers/admin";
import { fillForm, pastDate, randomMerchant, receiptCard, startClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";

test("home actions fit a narrow first viewport in Korean and English", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 520 });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("link", { name: "지출 청구서 작성하기" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("link", { name: "내 청구 확인하기" })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "English" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".home-actions a").first()).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".home-actions a").last()).toBeInViewport({ ratio: 1 });
});

test("receipt disclosure and review edit preserve the attachment and focus the same receipt", async ({ page }, info) => {
  await clearRateLimits();
  // The disclosure is offered after a successful precheck. Actual submission still checks for duplicates.
  await page.route("**/checkOwnDuplicates", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const { cards } = request.postDataJSON().data as { cards: { cardId: string }[] };
    const results = cards.map(({ cardId }) => ({ cardId, status: "checked", matches: [], more: 0, partial: false }));
    await route.fulfill({ json: { result: { enabled: true, results } } });
  });
  const email = uniqueEmail(`review-edit-${info.project.name}`);
  await startClaim(page, email);
  const merchant = randomMerchant("LocalReceiptMerchantWithARelativelyLongWord");
  const second = randomMerchant("Second Merchant");
  await fillForm(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [
      { file: await receiptJpeg("review-edit-a"), date: pastDate(2), merchant, amount: "35.55", itemCode: COMMITTEE.itemCode, description: "첫 번째 지출" },
      { file: await receiptJpeg("review-edit-b"), date: pastDate(1), merchant: second, amount: "10.25", itemCode: COMMITTEE.itemCode2, description: "두 번째 지출" },
    ],
    claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0101" },
  });
  const first = receiptCard(page, 1);
  const disclosure = first.getByRole("button", { name: "영수증 1 접기" });
  await expect(page.getByText(/임시 저장될 수 있습니다/)).toBeVisible();
  await expect(disclosure).toBeVisible();
  await disclosure.focus();
  await disclosure.press("Space");
  await expect(first.getByRole("button", { name: "영수증 1 펼치기" })).toBeFocused();
  await expect(first.getByPlaceholder("예: Costco")).toBeHidden();
  await expect(first.getByText(merchant)).toBeVisible();
  await page.getByRole("button", { name: "확인 화면으로" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  const review = page.locator(".review-card");
  await expect(review.locator(".review-total")).toHaveText(/\$45\.80/);
  await expect(review.locator(".review-receipt").first().locator(".review-line")).toHaveText(new RegExp(merchant));
  await page.getByRole("button", { name: "이 영수증 고치기 · 영수증 1" }).click();
  await expect(first).toBeFocused();
  await expect(first.getByPlaceholder("예: Costco")).toHaveValue(merchant);
  await expect(first.locator('.file-thumb[data-upload-status="done"]')).toBeVisible();
  await expect(receiptCard(page, 2).getByPlaceholder("예: Costco")).toHaveValue(second);

  await first.getByPlaceholder("0.00").first().fill("36.55");
  await page.getByRole("button", { name: "확인 화면으로" }).click();
  await expect(page.locator(".review-total")).toHaveText(/\$46\.80/);
  await page.getByRole("button", { name: "제출하기" }).click();
  await expect(page.getByRole("heading", { name: "제출했습니다" })).toBeFocused();
});
