// Scenario 6: new registration of a reset / new position account (design.md 9.14.4, 9.14.7, 9.14.10 B):
// login id -> [다음] -> registration form (name, member no, phone, personal email + 6-digit code) -> submit ->
// the committee chair approves with the personal email check -> set-password link to both addresses -> the holder
// sets a password -> login with the account email and with the personal email. Also: with registration stopped
// (settings/registration missing) no code mail is sent.
import { expect, test, type Page } from "@playwright/test";
import { clearRateLimits, db, fnLib, waitFor } from "../helpers/admin";
import { ACCOUNTS, loginIdOf } from "../helpers/accounts";
import { countCodeMails, linkTo, mailCode, readMail } from "../helpers/mail";
import { login, newActor, submitLogin } from "../helpers/staff";

test.beforeEach(async () => clearRateLimits());

/** A new unregistered dept account under committee 2 (media, 2.3), made by the real create path (9.1). */
async function newUnregisteredAccount(tag: string) {
  const accountId = `e2e-${tag}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e3)}`;
  const { ensureAccounts } = fnLib("accounts/create.js");
  const r = await ensureAccounts([{ accountId, accountType: "dept", scopeCode: "2.3", label: "미디어부 부장" }], "system");
  expect(r.created).toEqual([accountId]);
  return { accountId, loginId: loginIdOf(accountId) };
}

/** Login screen: the id of an unregistered account opens the registration form (9.14.4 1). */
async function openRegistration(page: Page, loginId: string) {
  await page.goto("/login");
  await page.locator("#login-id").fill(loginId);
  await page.getByRole("button", { name: "다음" }).click();
  const form = page.locator("form", { has: page.getByRole("heading", { name: "담당자 등록 신청" }) });
  await expect(form).toBeVisible();
  await expect(form.locator("#rg-login")).toHaveValue(loginId);
  return form;
}

async function fillDetails(page: Page, name: string, personal: string) {
  await page.locator("#rg-name").fill(name);
  await page.locator("#rg-member").fill("12345");
  await page.locator("#rg-phone").fill("213-555-0199");
  await page.locator("#rg-email").fill(personal);
}

test("new registration: personal email code, chair approval, set-password link, login with both addresses", async ({ page, browser }, info) => {
  const { accountId, loginId } = await newUnregisteredAccount(`reg${info.project.name}`);
  const personal = `holder-${accountId}@e2e.example.com`;
  const holderName = `등록${info.project.name === "phone" ? "폰" : "컴"}`;
  const form = await openRegistration(page, loginId);
  await fillDetails(page, holderName, personal);
  const since = Date.now();
  await form.getByRole("button", { name: "코드 받기" }).click();
  await expect(form.getByText("확인 코드를 보냈습니다.")).toBeVisible();
  const code = await mailCode("notify_email_code", personal, since);
  await page.locator("#rg-code").fill(code);
  await form.getByRole("button", { name: "확인", exact: true }).click();
  await expect(form.locator(".badge", { hasText: "확인됨" })).toBeVisible();
  await form.getByRole("button", { name: "등록 신청" }).click();
  await expect(page.getByText("등록 신청이 접수되었습니다.")).toBeVisible();
  await expect.poll(async () => (await db.doc(`users/${accountId}`).get()).get("status")).toBe("pending_approval");

  // While pending, the same login id answers "검토 중".
  await page.getByRole("button", { name: "로그인 화면으로" }).click();
  await page.locator("#login-id").fill(loginId);
  await page.getByRole("button", { name: "다음" }).click();
  await expect(page.getByText("등록 신청을 검토 중입니다.")).toBeVisible();

  // The committee chair approves after checking the personal email (9.14.10 B).
  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  // On phones 등록 승인 sits inside the 위원회 tab menu (design 8.3.4-1).
  if (info.project.name === "phone") {
    await chair.getByRole("button", { name: "위원회" }).click();
    await chair.getByRole("menuitem", { name: "부장 등록 승인", exact: true }).click();
  } else {
    await chair.getByRole("link", { name: "부장 등록 승인", exact: true }).first().click();
  }
  await expect(chair.getByRole("heading", { name: "등록 승인", level: 1 })).toBeVisible();
  const card = chair.locator(".card", { has: chair.getByRole("heading", { name: new RegExp(accountId) }) });
  await expect(card).toContainText(holderName);
  await expect(card).toContainText(personal);
  const approveBtn = card.getByRole("button", { name: "승인", exact: true });
  await expect(approveBtn).toBeDisabled();
  await card.getByLabel(/개인 이메일 확인함/).check();
  await card.locator("select").first().selectOption({ label: "대면으로 확인" });
  const approvedAt = Date.now();
  await approveBtn.click();
  await expect(chair.getByText("승인했습니다. 두 주소로 등록 완료 링크를 보냈습니다.")).toBeVisible();

  // One link per address (account email + personal email); the personal one is used here.
  const toAccount = await readMail({ type: "registration_approved", address: loginId, after: approvedAt });
  expect(toAccount.links.length).toBeGreaterThan(0);
  const mail = await readMail({ type: "registration_approved", address: personal, after: approvedAt });
  await page.goto(linkTo(mail, "/register/complete"));
  await expect(page.getByRole("heading", { name: "등록 마치기" })).toBeVisible();
  const password = `Media-pass-${Math.random().toString(36).slice(2, 8)}!`;
  await page.locator("#np1").fill(password);
  await page.locator("#np2").fill(password);
  await page.getByRole("button", { name: "비밀번호 정하기" }).click();
  await expect(page.getByText("완료되었습니다. 새 비밀번호로 다시 로그인해 주세요.")).toBeVisible({ timeout: 60_000 });
  await waitFor("account active", async () => (await db.doc(`users/${accountId}`).get()).get("status") === "active", 30_000);
  await page.getByRole("button", { name: "로그인 화면으로" }).click();
  await expect(page).toHaveURL(/\/login$/);

  // Login with the account email, then (another browser) with the personal email (9.14.7). The account email is not
  // a notify email yet (9.14.4 4)), so 내 정보 asks to confirm it (9.13); [나중에] goes on to 결재 대기.
  for (const [p, id] of [[page, loginId], [await newActor(browser, info), personal]] as const) {
    await submitLogin(p, id, password);
    await expect(p.getByRole("heading", { name: "새 로그인 메일을 확인해 주세요" })).toBeVisible();
    await expect(p.locator(".topbar")).toContainText(holderName);
    await p.getByRole("button", { name: "나중에" }).click();
    await expect(p.getByRole("heading", { name: "결재 대기" })).toBeVisible();
  }
  const u = (await db.doc(`users/${accountId}`).get()).data()!;
  expect(u.loginAlias?.email).toBe(personal);
});

test("stopped registration (no settings/registration) sends no code", async ({ page }, info) => {
  const { loginId } = await newUnregisteredAccount(`stop${info.project.name}`);
  const personal = `stop-${Date.now().toString(36)}@e2e.example.com`;
  const ref = db.doc("settings/registration");
  const saved = (await ref.get()).data();
  await ref.delete();
  try {
    const form = await openRegistration(page, loginId);
    await fillDetails(page, "멈춤", personal);
    const since = Date.now();
    await form.getByRole("button", { name: "코드 받기" }).click();
    await expect(form.getByText("지금은 이 계정의 등록 신청을 받을 수 없습니다.", { exact: false })).toBeVisible();
    await page.waitForTimeout(1500);
    expect(await countCodeMails("notify_email_code", personal, since)).toBe(0);
  } finally {
    if (saved) await ref.set(saved);
  }
});
