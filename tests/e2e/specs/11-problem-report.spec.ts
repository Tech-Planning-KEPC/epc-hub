import { expect, test } from "@playwright/test";
import { clearRateLimits, db } from "../helpers/admin";
import { uniqueEmail, verifyEmail } from "../helpers/claimant";

test("problem report can be reached from the home footer at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/");
  const login = page.getByRole("link", { name: "부장·위원장·재정부 로그인" });
  const report = page.getByRole("link", { name: "문제 신고" });
  await expect(login).toBeVisible();
  await expect(report).toBeVisible();
  expect(await login.evaluate((el) => getComputedStyle(el).fontSize))
    .toBe(await report.evaluate((el) => getComputedStyle(el).fontSize));
  expect(await page.locator("body").evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(320);
  await report.click();
  await expect(page.getByRole("heading", { name: "이메일 확인" })).toBeVisible();
  await expect(page.getByRole("link", { name: "tech-planning@kepc.org" }))
    .toHaveAttribute("href", "mailto:tech-planning@kepc.org");
  await expect(page.getByRole("textbox", { name: "무엇이 문제였나요?" })).toHaveCount(0);
});

test("a verified report survives a lost receipt response without a second submission", async ({ page }) => {
  await clearRateLimits();
  const requests: Array<{ draftId: string; device?: unknown }> = [];
  await page.route("**/submitProblemReport", async (route) => {
    requests.push(route.request().postDataJSON().data);
    if (requests.length === 1) {
      await route.fetch();
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await page.goto("/report");
  await verifyEmail(page, uniqueEmail("report"));
  await expect(page.getByRole("textbox", { name: "보내는 사람" })).toHaveAttribute("readonly", "");
  await expect(page.getByRole("checkbox", { name: "기기 정보 함께 보내기" })).not.toBeChecked();
  const send = page.getByRole("button", { name: "보내기", exact: true });
  await expect(send).toBeDisabled();
  await page.getByRole("textbox", { name: "무엇이 문제였나요?" }).fill("이전 화면을 계속 불러오는 중입니다.");
  await send.click();
  await expect(page.getByRole("alert")).toHaveText("신고를 접수하지 못했습니다. 다시 시도해 주세요.");
  await send.click();
  const receipt = page.getByText(/접수되었습니다\(접수 번호 R-\d{8}-\d{4}\)/);
  await expect(receipt).toBeVisible();
  expect(requests.map((request) => request.draftId)).toEqual([requests[0].draftId, requests[0].draftId]);
  expect(requests.every((request) => !("device" in request))).toBe(true);
  const saved = await db.doc(`problemReports/${requests[0].draftId}`).get();
  expect(await receipt.textContent()).toContain(saved.get("reportNumber"));
  expect(saved.get("device")).toEqual({});
  const sent = await db.collection("mailEvents").where("data.reportId", "==", requests[0].draftId).get();
  expect(sent.size).toBe(1);
});

test("device information is opt-in, restricted to categories and a build number", async ({ page }) => {
  await clearRateLimits();
  await page.goto("/?private=e2e#not-diagnostic");
  await page.getByRole("link", { name: "문제 신고" }).click();
  await verifyEmail(page, uniqueEmail("report-device"));
  await page.getByRole("textbox", { name: "무엇이 문제였나요?" }).fill("영수증 화면이 비어 있습니다.");
  await page.getByRole("checkbox", { name: "기기 정보 함께 보내기" }).check();
  const submitting = page.waitForRequest("**/submitProblemReport");
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  const { device } = (await submitting).postDataJSON().data;
  expect(device).toEqual({
    screen: "home",
    browser: expect.stringMatching(/^(safari|chrome|kakaotalk|samsung|firefox|edge|other)$/),
    os: expect.stringMatching(/^(ios|android|windows|mac|other)$/),
    width: expect.stringMatching(/^(<360|360-639|640-1023|>=1024)$/),
    version: expect.stringMatching(/^[A-Za-z0-9._-]{1,40}$/),
  });
  await expect(page.getByText(/접수되었습니다\(접수 번호/)).toBeVisible();
});

test("reporting requires a new code even for a remembered email and after changing email", async ({ page }) => {
  await clearRateLimits();
  const known = uniqueEmail("report-known-device");
  const replacement = uniqueEmail("report-new-email");
  const remembers = (address: string) => page.evaluate((email) => {
    const devices = JSON.parse(localStorage.getItem("epc.claim.devices.v1") ?? "{}");
    return Object.hasOwn(devices, email);
  }, address);
  await page.goto("/claim/new");
  await verifyEmail(page, known);
  await expect(page.locator("#cl-committee")).toBeVisible();
  await expect.poll(() => remembers(known)).toBe(true);

  await page.goto("/report");
  const currentCheck = page.waitForRequest("**/verifyClaimantEmail");
  await verifyEmail(page, known);
  const firstDraft = (await currentCheck).postDataJSON().data.draftId;
  const sender = page.getByRole("textbox", { name: "보내는 사람" });
  await expect(sender).toHaveValue(known);
  const resetting = page.waitForResponse("**/resetProblemReportEmail");
  await page.getByRole("button", { name: "다른 이메일로" }).click();
  expect((await resetting).ok()).toBe(true);
  await expect(sender).toHaveCount(0);
  const original = await db.doc(`drafts/${firstDraft}`).get();
  expect(original.get("status")).toBe("void");
  expect(original.get("emailVerifiedAt")).toBeNull();
  const nextCheck = page.waitForRequest("**/verifyClaimantEmail");
  await verifyEmail(page, replacement);
  expect((await nextCheck).postDataJSON().data.draftId).not.toBe(firstDraft);
  await expect(sender).toHaveValue(replacement);
  expect(await remembers(replacement)).toBe(false);
});
