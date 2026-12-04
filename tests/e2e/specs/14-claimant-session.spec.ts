import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { claimIdByNo, clearRateLimits, getClaim } from "../helpers/admin";
import { fillForm, pastDate, randomAmount, randomMerchant, reviewAndSubmit, startClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { login } from "../helpers/staff";

function claimantDraft(page: Page) {
  return page.waitForResponse((response) => response.url().endsWith("/createDraft") && response.status() === 200)
    .then(async (response) => (await response.json()).result.draftId as string);
}

async function anonymousUid(page: Page) {
  return page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((item) => item.startsWith("firebase:authUser:") && item.endsWith(":claimant"));
    return key ? (JSON.parse(sessionStorage.getItem(key)!) as { uid: string }).uid : null;
  });
}

test.beforeEach(async () => clearRateLimits());

for (const staff of [ACCOUNTS.leader, ACCOUNTS.chair, ACCOUNTS.finance]) {
  test(`claim submits in a second tab while ${staff.accountType} stays signed in`, async ({ page, context }, info) => {
    await login(page, staff);
    const claimant = await context.newPage();
    const tag = `q71-${staff.accountType}-${info.project.name}`;
    const seen = new Set<string>();
    claimant.on("request", (request) => { seen.add(new URL(request.url()).pathname); });
    try {
      const input = {
        email: uniqueEmail(tag), committee: COMMITTEE.code, dept: COMMITTEE.deptCode,
        receipts: [{
          file: await receiptJpeg(tag), date: pastDate(7), merchant: randomMerchant("Claimant isolation"),
          amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "직책 로그인 동시 시험",
        }],
        claimant: { nameKo: "청구시험", nameEn: "Q TEST", phone: "213-555-0101" },
      };
      await startClaim(claimant, input.email);
      const uid = await anonymousUid(claimant);
      const total = await fillForm(claimant, input);
      let expectedStaff = staff;
      if (staff.accountType === "dept") {
        await page.getByRole("button", { name: `${staff.holderName} 메뉴` }).click();
        await page.getByRole("menuitem", { name: "로그아웃" }).click();
        await expect(page).toHaveURL(/\/login$/);
        await login(page, ACCOUNTS.chair);
        expectedStaff = ACCOUNTS.chair;
        expect(await anonymousUid(claimant)).toBe(uid);
      }
      await reviewAndSubmit(claimant, { nameEn: input.claimant.nameEn, total });
      const done = claimant.locator(".done-card");
      await expect(done.getByRole("heading", { name: "제출했습니다" })).toBeVisible({ timeout: 60_000 });
      const claimNo = (await done.locator(".total-big").textContent())!.trim();
      expect((await getClaim(await claimIdByNo(claimNo))).status).toBe("dept_review");
      expect([...seen].some((path) => path.endsWith("/getMyAccount"))).toBe(false);
      await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();
      await page.goto("/app");
      await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();
      await expect(page.locator(".topbar")).toContainText(expectedStaff.holderName);
    } finally {
      await claimant.close();
    }
  });
}

test("simultaneous first claimant tabs own separate drafts and reload retains the tab UID", async ({ page, context }) => {
  const second = await context.newPage();
  try {
    const drafted = [claimantDraft(page), claimantDraft(second)];
    await Promise.all([page.goto("/claim/new"), second.goto("/claim/new")]);
    const [firstDraft, secondDraft] = await Promise.all(drafted);
    expect(firstDraft).not.toBe(secondDraft);
    const firstUid = await anonymousUid(page);
    const secondUid = await anonymousUid(second);
    expect(firstUid).toBeTruthy();
    expect(secondUid).toBeTruthy();
    expect(firstUid).not.toBe(secondUid);
    const reloaded = claimantDraft(page);
    await page.reload();
    expect(await reloaded).not.toBe(firstDraft);
    expect(await anonymousUid(page)).toBe(firstUid);
    expect(await anonymousUid(second)).toBe(secondUid);
  } finally {
    await second.close();
  }
});

test("opening password self reset warns before ending a staff login", async ({ page, context }) => {
  await login(page, ACCOUNTS.leader);
  const reset = await context.newPage();
  try {
    await reset.goto("/password/self-reset");
    await expect(reset.getByText("계속하면 이 브라우저의 다른 탭에서도 직책 계정이 로그아웃됩니다.")).toBeVisible();
    await expect(reset.getByRole("button", { name: "확인 코드 받기" })).toBeDisabled();
    await page.goto("/app");
    await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();
    await reset.getByRole("button", { name: "로그아웃하고 계속하기" }).click();
    await reset.getByLabel("로그인 아이디 또는 로그인용 개인 이메일").fill("fixture@e2e.example.com");
    await expect(reset.getByRole("button", { name: "확인 코드 받기" })).toBeEnabled();
    await expect(page).toHaveURL(/\/login$/);
  } finally {
    await reset.close();
  }
});

test("a copied lookup tab can replace the first lookup and the first can restart", async ({ page }) => {
  const originalDraft = claimantDraft(page);
  await page.goto("/claim/view");
  await originalDraft;
  const originalUid = await anonymousUid(page);
  await page.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/claim/view";
    link.target = "_blank";
    link.rel = "opener";
    link.textContent = "조회 탭 열기";
    document.body.prepend(link);
  });

  const [copy] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("link", { name: "조회 탭 열기" }).click(),
  ]);
  try {
    await expect(copy.getByRole("button", { name: "확인 코드 받기" })).toBeVisible();
    await copy.locator("#cl-email").fill("copy@e2e.example.com");
    await expect(copy.getByRole("button", { name: "확인 코드 받기" })).toBeEnabled();
    expect(await anonymousUid(copy)).toBe(originalUid);
    await page.locator("#cl-email").fill("original@e2e.example.com");
    await page.getByRole("button", { name: "확인 코드 받기" }).click();
    await expect(page.getByText("조회 시간이 끝났어요. 이메일을 다시 확인해 주세요.")).toBeVisible();
    const restarted = claimantDraft(page);
    await page.getByRole("button", { name: "이메일 다시 확인" }).click();
    expect(await restarted).not.toBe(await originalDraft);
  } finally {
    await copy.close();
  }
});
