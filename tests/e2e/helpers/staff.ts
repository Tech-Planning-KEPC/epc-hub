// Staff (position account) UI steps: login, open a claim from 결재 대기, approve / reject (design.md 8.2).
import { expect, type Browser, type Page, type TestInfo } from "@playwright/test";
import type { E2EAccount } from "./accounts";

/** A separate browser context (own login) with the same device settings as the running project. */
export async function newActor(browser: Browser, info: TestInfo): Promise<Page> {
  const u = info.project.use;
  const ctx = await browser.newContext({
    baseURL: u.baseURL,
    viewport: u.viewport,
    userAgent: u.userAgent,
    deviceScaleFactor: u.deviceScaleFactor,
    isMobile: u.isMobile,
    hasTouch: u.hasTouch,
    locale: u.locale,
    timezoneId: u.timezoneId,
  });
  return ctx.newPage();
}

/** Login screen (9.14.4): login id -> [다음] -> password -> [로그인]. Stops on the next screen. */
export async function submitLogin(page: Page, loginId: string, password: string) {
  await page.goto("/login");
  await page.locator("#login-id").fill(loginId);
  await page.getByRole("button", { name: "다음" }).click();
  await page.locator("#login-pw").fill(password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
}

export async function login(page: Page, a: Pick<E2EAccount, "loginId" | "password" | "holderName">, opts: { loginId?: string } = {}) {
  await submitLogin(page, opts.loginId ?? a.loginId, a.password);
  await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();
  await expect(page.locator(".topbar")).toContainText(a.holderName);
}

/** The queue row of a claim (by claim number) in 결재 대기. */
export const queueRow = (page: Page, claimNo: string) =>
  page.locator("a.list-item", { has: page.locator("strong", { hasText: new RegExp(`^${claimNo}$`) }) });

export async function openFromQueue(page: Page, claimNo: string) {
  await page.getByRole("link", { name: "결재 대기" }).first().click();
  const row = queueRow(page, claimNo).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByRole("heading", { name: claimNo, level: 1 })).toBeVisible();
}

export async function approve(page: Page, claimNo: string) {
  await page.locator(".wf-detail-actions").getByRole("button", { name: "승인" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByRole("button", { name: "승인하기" }).click();
  await expect(page.getByText(`${claimNo} 승인했습니다.`)).toBeVisible();
}

export async function reject(page: Page, claimNo: string, reason: string) {
  await page.locator(".wf-detail-actions").getByRole("button", { name: "반려" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.locator("#wf-reason").fill(reason);
  await dlg.getByRole("button", { name: "반려하기" }).click();
  await expect(page.getByText(`${claimNo} 반려했습니다.`)).toBeVisible();
}

/** Every receipt thumbnail in the claim detail is a loaded image (signed / emulator URL works). */
export async function expectThumbsLoaded(page: Page, count: number) {
  const imgs = page.locator(".wf-detail-pane .wf-thumb img");
  await expect(imgs).toHaveCount(count);
  await expect(page.locator(".wf-detail-pane .wf-thumb.error")).toHaveCount(0);
  for (let i = 0; i < count; i++) {
    await expect.poll(() => imgs.nth(i).evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
}
