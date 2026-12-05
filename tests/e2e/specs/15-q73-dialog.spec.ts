import { expect, test } from "@playwright/test";
import { ACCOUNTS } from "../helpers/accounts";
import { login } from "../helpers/staff";

test("재인증 중에는 위의 대화상자만 키보드를 받고 기존 입력이 남는다", async ({ page }) => {
  await login(page, ACCOUNTS.chair);
  await page.goto("/app/committee");
  await expect(page.getByRole("heading", { name: "우리 위원회 부서" })).toBeVisible();
  await page.getByRole("checkbox").first().check();
  await page.getByRole("button", { name: "초기화", exact: true }).click();

  const parent = page.getByRole("dialog", { name: "부장 계정 초기화" });
  await expect(parent.getByRole("heading", { name: "부장 계정 초기화" })).toBeFocused();
  await parent.getByLabel("사유 (5자 이상)").fill("중첩 창 테스트 사유");
  await page.route("**/resetAccounts", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 401,
      json: { error: { status: "UNAUTHENTICATED", message: "reauth_required", details: { reason: "reauth_required" } } },
    });
  });
  await parent.getByRole("button", { name: "초기화", exact: true }).click();
  const reauth = page.getByRole("dialog", { name: "비밀번호 다시 입력" });
  await expect(reauth.getByLabel("비밀번호")).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.keyboard.press("Shift+Tab");
  await expect(reauth.getByRole("button", { name: "취소" })).toBeFocused();
  await page.keyboard.press("Escape");

  await expect(reauth).toHaveCount(0);
  await expect(parent.getByLabel("사유 (5자 이상)")).toHaveValue("중첩 창 테스트 사유");
  await expect.poll(() => parent.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(parent).toHaveCount(0);
});
