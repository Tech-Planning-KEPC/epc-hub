// Scenario 9: claimant screens in English (design 8.3.7). Switch the language on the claim form, check a few
// English labels and buttons, submit a claim in English, and see that the choice is remembered in this browser
// while a fresh browser context still starts in Korean. Staff screens are not affected (Korean only).
// The shared helpers find elements by their Korean names, so the English steps are written out here.
import { expect, test, type Page } from "@playwright/test";
import { claimIdByNo, clearRateLimits, getClaim } from "../helpers/admin";
import { COMMITTEE } from "../helpers/accounts";
import { attachFile, cents, fmt, pastDate, randomAmount, randomMerchant, receiptCard, uniqueEmail, verifyEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { E2E } from "../helpers/env";

test.beforeEach(async () => clearRateLimits());

const langToggle = (page: Page) => page.getByRole("group", { name: /화면 언어|Language/ });

test("claimant switches to English, submits a claim, and the choice is remembered", async ({ page, browser }, info) => {
  const email = uniqueEmail(`s9-${info.project.name}`);

  // Home starts in Korean; the toggle sits in the top right corner.
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(langToggle(page).getByRole("button", { name: "한글" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("link", { name: "지출 청구서 작성하기" }).click();
  await expect(page).toHaveURL(/\/claim\/new$/);
  await expect(page.getByRole("heading", { name: "지출 청구서 작성" })).toBeVisible();

  // Switch on the claim form (AppHeader, top right).
  await langToggle(page).getByRole("button", { name: "English" }).click();
  await expect(langToggle(page).getByRole("button", { name: "English" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("heading", { name: "Expense claim", level: 1 })).toBeVisible();
  await verifyEmail(page, email, { lang: "en" });

  // English labels and buttons on the form.
  await expect(page.locator("#cl-committee")).toBeVisible();
  await expect(page.getByText("Fill in every field not marked (optional)")).toBeVisible();
  const card = receiptCard(page, 1, "en");
  await expect(card.getByRole("heading", { name: "Receipt 1" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Scan receipt" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Choose from photos/files" })).toBeVisible();
  await expect(card.getByLabel("Receipt date")).toBeVisible();
  await expect(card.getByLabel("Receipt amount ($)")).toBeVisible();
  await expect(card.getByText("No merchant name")).toBeVisible();
  await expect(card.getByRole("button", { name: "Claim part only" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Split items" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Pick up at church" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Mail to me" })).toBeVisible();

  // Missing fields: the error summary is in English.
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByText("Please check these fields")).toBeVisible();
  await expect(page.getByRole("link", { name: "Choose a committee." })).toBeVisible();

  // Fill the claim. Committee/department/item names stay as in the church code table (Korean).
  await page.locator("#cl-committee").selectOption(COMMITTEE.code);
  await page.locator("#cl-dept").selectOption(COMMITTEE.deptCode);
  const amount = randomAmount();
  const merchant = randomMerchant("Trader Joes");
  // The scanner dialog (full screen, no toggle inside) follows the chosen language.
  await attachFile(card, await receiptJpeg("s9-a"), 1, "en");
  await card.getByLabel("Receipt date").fill(pastDate(4));
  await card.getByLabel("Merchant", { exact: true }).fill(merchant);
  await card.getByLabel("Receipt amount ($)").fill(amount);
  await card.getByLabel("Expense item", { exact: true }).selectOption(COMMITTEE.itemCode);
  await card.getByLabel("Description").fill("Fellowship snacks");
  await page.getByLabel("Korean name").fill("홍길동");
  await page.getByLabel("English name (as printed on the check)").fill("GILDONG HONG");
  await page.getByLabel("Phone", { exact: true }).fill("213-555-0109");
  await expect(page.locator(".claim-total")).toContainText("Receipts: 1");
  await expect(page.locator(".claim-total")).toContainText(fmt(cents(amount)));

  // Review and submit.
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByRole("heading", { name: "Review before submitting" })).toBeVisible();
  await expect(page.locator(".payee-confirm")).toContainText("Check payee");
  await expect(page.locator(".payee-confirm")).toContainText("GILDONG HONG");
  await expect(page.locator(".total-big")).toHaveText(fmt(cents(amount)));
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  const done = page.locator(".done-card");
  await expect(done.getByRole("heading", { name: "Submitted" })).toBeVisible({ timeout: 60_000 });
  await expect(done.getByText("Claim number")).toBeVisible();
  const claimNo = (await done.locator(".total-big").textContent())!.trim();
  expect(claimNo).toMatch(/^\d{4}-\d+/);

  // The server stores the same data as a Korean submission.
  const claim = await getClaim(await claimIdByNo(claimNo));
  expect(claim.status).toBe("dept_review");
  expect(claim.totalCents).toBe(cents(amount));

  // Remembered in this browser: home is in English after a reload.
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Online Expense Claims" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Check my claims" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // Staff screens stay Korean even with English chosen.
  await page.getByRole("link", { name: /Leader & finance login/ }).click();
  await expect(page.getByText("지출 청구 · 결재")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");

  // A fresh browser (no stored choice) starts in Korean.
  const fresh = await browser.newContext({ baseURL: E2E.webUrl, locale: "en-US" });
  try {
    const p2 = await fresh.newPage();
    await p2.goto("/claim/new");
    await expect(p2.getByRole("heading", { name: "지출 청구서 작성" })).toBeVisible();
    await expect(p2.locator("html")).toHaveAttribute("lang", "ko");
    await expect(langToggle(p2).getByRole("button", { name: "한글" })).toHaveAttribute("aria-pressed", "true");
  } finally {
    await fresh.close();
  }
});
