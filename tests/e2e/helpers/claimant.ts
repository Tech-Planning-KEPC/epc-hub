// Claimant-side UI steps (design.md 8.1) shared by the specs.
import { expect, type Locator, type Page } from "@playwright/test";
import { claimantEmailCode } from "./mail";
import type { Fixture } from "./images";

export interface ReceiptInput {
  file: Fixture;
  date: string; // YYYY-MM-DD
  merchant: string;
  amount: string; // dollars, e.g. "12.34"
  itemCode: string;
  description: string;
}

export const uniqueEmail = (tag: string) =>
  `claimant-${tag}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}@e2e.example.com`;

/** A date some days back (Pacific). */
export function pastDate(daysBack: number): string {
  const d = new Date(Date.now() - daysBack * 86400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(d);
}
/** Random amount and merchant so "same info" (date + amount + merchant) never matches another test by accident. */
export const randomAmount = () => `${10 + Math.floor(Math.random() * 400)}.${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
export const randomLetters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
export const randomMerchant = (base: string) => `${base} ${Math.random().toString(36).slice(2, 7)}`;

export const cents = (dollars: string) => Math.round(Number(dollars) * 100);
export const fmt = (c: number) => `$${Math.floor(c / 100).toLocaleString("en-US")}.${String(c % 100).padStart(2, "0")}`;

/** Claimant screen language (design 8.3.7). The helpers default to Korean, the default language. */
export type Lang = "ko" | "en";

/** Texts the helpers look for, per claimant screen language (web/src/i18n/ko.ts, en.ts). */
export const UI_TEXT = {
  ko: {
    verifyTitle: "이메일 확인",
    sendCode: /확인 코드 받기|코드 다시 받기/,
    codeSent: "6자리 코드를 보냈어요",
    verify: "확인",
    receipt: (n: number) => `영수증 ${n}`,
    scan: "영수증 스캔",
    done: "완료",
    uploading: "올리는 중…",
    merchantPh: "예: Costco",
    descPh: "예: VIP 집회 다과",
    newClaim: "지출 청구서 작성하기",
    toReview: "확인 화면으로",
    submit: "제출하기",
    myClaims: "내 청구 확인",
    editTitle: "청구서 수정해서 다시 제출",
  },
  en: {
    verifyTitle: "Verify your email",
    sendCode: /Send code|Resend code/,
    codeSent: "We sent a 6-digit code",
    verify: "Verify",
    receipt: (n: number) => `Receipt ${n}`,
    scan: "Scan receipt",
    done: "Done",
    uploading: "Uploading…",
    merchantPh: "e.g. Costco",
    descPh: "e.g. Snacks for VIP meeting",
    newClaim: "Submit an expense claim",
    toReview: "Review",
    submit: "Submit",
    myClaims: "My claims",
    editTitle: "Edit and resubmit claim",
  },
} as const;

/** Email verification step (new claim: type the address; fixed-email drafts: just send the code). */
export async function verifyEmail(page: Page, email: string, opts: { fixed?: boolean; lang?: Lang } = {}) {
  const T = UI_TEXT[opts.lang ?? "ko"];
  const box = page.locator(".card", { has: page.getByRole("heading", { name: T.verifyTitle }) });
  await expect(box).toBeVisible();
  if (!opts.fixed) await page.locator("#cl-email").fill(email);
  const since = Date.now();
  await box.getByRole("button", { name: T.sendCode }).click();
  // A browser that already verified this email on a new claim is remembered (design Q53): no code, straight on.
  const sent = box.getByText(T.codeSent);
  const form = page.locator("#cl-committee");
  await expect(sent.or(form)).toBeVisible();
  if (await form.isVisible()) return;
  const code = await claimantEmailCode(email, since);
  await page.locator("#cl-code").fill(code);
  await box.getByRole("button", { name: T.verify, exact: true }).click();
}

export const receiptCard = (page: Page, n: number, lang: Lang = "ko") =>
  page.locator(`section.receipt-card[aria-label="${UI_TEXT[lang].receipt(n)}"]`);

/** The in-page crop editor (8.1 영수증 스캔), opened for every picked photo. */
export const scannerDialog = (page: Page, lang: Lang = "ko") => page.getByRole("dialog", { name: UI_TEXT[lang].scan });

/** Accept the photo in the scanner, whose default view is the corner editor (design Q55): press [완료]. */
export async function finishScan(page: Page, lang: Lang = "ko") {
  const dlg = scannerDialog(page, lang);
  const done = UI_TEXT[lang].done;
  await expect(dlg.getByRole("button", { name: done })).toBeEnabled({ timeout: 30_000 });
  await dlg.getByRole("button", { name: done }).click();
}

/** [사진첩/파일에서 고르기]: photos go through the crop editor one by one; PDFs are uploaded as they are. */
export async function attachFile(card: Locator, file: Fixture, expectedCount = 1, lang: Lang = "ko") {
  await card.locator('input[type="file"][multiple]').setInputFiles(file);
  if (file.mimeType.startsWith("image/")) {
    await finishScan(card.page(), lang);
    await expect(scannerDialog(card.page(), lang)).toHaveCount(0);
  }
  await expect(card.locator(".file-thumb")).toHaveCount(expectedCount);
  await expect(card.locator('.file-thumb[data-upload-status="uploading"]')).toHaveCount(0, { timeout: 30_000 });
  await expect(card.locator(".file-thumb .error")).toHaveCount(0);
}

/** Fill one receipt card. */
export async function fillReceipt(card: Locator, r: ReceiptInput) {
  await attachFile(card, r.file);
  await card.locator('input[type="date"]').fill(r.date);
  await card.getByPlaceholder("예: Costco").fill(r.merchant);
  await card.getByPlaceholder("0.00").first().fill(r.amount);
  await card.locator(".alloc select").first().selectOption(r.itemCode);
  await card.getByPlaceholder("예: VIP 집회 다과").first().fill(r.description);
}

export interface ClaimantInfo {
  nameKo: string;
  nameEn: string;
  phone: string;
}

export async function chooseDepartment(page: Page, committeeCode: string, deptCode: string) {
  await page.locator("#cl-committee").selectOption(committeeCode);
  await page.locator("#cl-dept").selectOption(deptCode);
}

export async function fillClaimant(page: Page, c: ClaimantInfo) {
  await page.locator("#cl-nameko").fill(c.nameKo);
  await page.locator("#cl-nameen").fill(c.nameEn);
  await page.locator("#cl-phone").fill(c.phone);
}

export const totalBar = (page: Page) => page.locator(".claim-total");

/** Start a claim from the home page through to the form step. */
export async function startClaim(page: Page, email: string, _opts: { remember?: boolean } = {}) {
  await page.goto("/");
  await page.getByRole("link", { name: "지출 청구서 작성하기" }).click();
  await expect(page).toHaveURL(/\/claim\/new$/);
  await verifyEmail(page, email);
  await expect(page.locator("#cl-committee")).toBeVisible();
}

export interface NewClaim {
  email: string;
  remember?: boolean;
  committee: string;
  dept: string;
  receipts: ReceiptInput[];
  claimant: ClaimantInfo;
}

/** Fill the form (after email verification) and go to the review screen; checks the automatic total. */
export async function fillForm(page: Page, opts: NewClaim) {
  await chooseDepartment(page, opts.committee, opts.dept);
  for (let i = 0; i < opts.receipts.length; i++) {
    if (i > 0) await page.getByRole("button", { name: "+ 영수증 추가" }).click();
    await fillReceipt(receiptCard(page, i + 1), opts.receipts[i]);
  }
  const total = opts.receipts.reduce((s, r) => s + cents(r.amount), 0);
  await expect(totalBar(page)).toContainText(`영수증 ${opts.receipts.length}개`);
  await expect(totalBar(page)).toContainText(fmt(total));
  await fillClaimant(page, opts.claimant);
  return total;
}

export async function reviewAndSubmit(page: Page, opts: { nameEn: string; total: number; submitLabel?: string }) {
  await page.getByRole("button", { name: "확인 화면으로" }).click();
  await expect(page.locator(".payee-confirm")).toContainText(opts.nameEn);
  await expect(page.locator(".total-big")).toHaveText(fmt(opts.total));
  await page.getByRole("button", { name: opts.submitLabel ?? "제출하기" }).click();
}

/** Full new claim through the UI. Returns the claim number shown on the done card. */
export async function submitNewClaim(page: Page, opts: NewClaim) {
  await startClaim(page, opts.email, { remember: opts.remember });
  const total = await fillForm(page, opts);
  await reviewAndSubmit(page, { nameEn: opts.claimant.nameEn, total });
  const done = page.locator(".done-card");
  await expect(done.getByRole("heading", { name: "제출했습니다" })).toBeVisible({ timeout: 60_000 });
  const claimNo = (await done.locator(".total-big").textContent())!.trim();
  return { claimNo, total };
}
