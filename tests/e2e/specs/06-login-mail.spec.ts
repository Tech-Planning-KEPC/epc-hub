// Scenario 6: first login of a new position account with the login mail code (design.md 2.2, 9.2, 9.5, 14
// "로그인 아이디·로그인 메일"): login with tech-planning+{code}@kepc.org and the account code as password → code
// step → code from the login mail → registration form shows the login mail as verified → submit → the chair
// approves → completion link → login. Also: a wrong code and a stopped registration (settings/registration.mode
// missing) answer with the same generic messages and no code mail.
import { expect, test, type Page } from "@playwright/test";
import { clearRateLimits, db, fnLib, waitFor } from "../helpers/admin";
import { ACCOUNTS, loginIdOf, type E2EAccount } from "../helpers/accounts";
import { countCodeMails, linkTo, mailCode, readMail } from "../helpers/mail";
import { login, newActor } from "../helpers/staff";

test.beforeEach(async () => clearRateLimits());

const GENERIC_LOGIN = "아이디 또는 비밀번호가 맞지 않습니다.";
const SENT = "입력한 정보가 맞으면 로그인 메일로 확인 코드를 보냈습니다.";
const BAD_CODE = "확인 코드가 맞지 않거나 시간이 지났습니다.";

/** A new unregistered dept account under committee 2 (media, 2.3), made by the real create path (9.1). */
async function newUnregisteredAccount(tag: string) {
  const accountId = `e2e-${tag}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e3)}`;
  const { ensureAccounts } = fnLib("accounts/create.js");
  const r = await ensureAccounts([{ accountId, accountType: "dept", scopeCode: "2.3", label: "미디어부 부장" }], "system");
  expect(r.created).toEqual([accountId]);
  return { accountId, loginId: loginIdOf(accountId) };
}

/** Normal login form with the initial password: generic error + the code step (9.2 같은 응답). */
async function startFirstLogin(page: Page, loginId: string, password: string) {
  await page.goto("/login");
  await page.locator("#login-id").fill(loginId);
  await page.locator("#login-pw").fill(password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByText(GENERIC_LOGIN)).toBeVisible();
  const step = page.locator("form", { has: page.locator("#il-code") });
  await expect(step).toContainText(SENT);
  await expect(step).toContainText(loginId);
  return step;
}

test("first login with the login mail code, registration, approval, completion and login", async ({ page, browser }, info) => {
  const { accountId, loginId } = await newUnregisteredAccount(`reg${info.project.name}`);
  const since = Date.now();
  const step = await startFirstLogin(page, loginId, accountId);
  const code = await mailCode("initial_login_code", loginId, since);

  // A wrong code: the same message for every failure.
  const wrong = code === "000000" ? "111111" : "000000";
  await page.locator("#il-code").fill(wrong);
  await step.getByRole("button", { name: "확인", exact: true }).click();
  await expect(step.getByText(BAD_CODE)).toBeVisible();

  // The right code opens the registration form with the login mail already verified.
  await page.locator("#il-code").fill(code);
  await step.getByRole("button", { name: "확인", exact: true }).click();
  await expect(page).toHaveURL(/\/register$/);
  await expect(page.getByRole("heading", { name: "담당자 등록 신청" })).toBeVisible();
  await expect(page.getByLabel("로그인 메일")).toHaveValue(loginId);
  await expect(page.getByText("로그인 메일 · 확인됨")).toBeVisible();
  const holderName = `등록${info.project.name === "phone" ? "폰" : "컴"}`;
  await page.locator("#rg-name").fill(holderName);
  await page.locator("#rg-phone").fill("213-555-0199");
  await page.getByRole("button", { name: "등록 신청" }).click();
  await expect(page.getByRole("heading", { name: "등록 신청을 받았습니다" })).toBeVisible();
  const user = (await db.doc(`users/${accountId}`).get()).data()!;
  expect(user.status).toBe("pending_approval");

  // The committee chair approves; the completion link goes to the login mail.
  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  // On phones 등록 승인 sits inside the 위원회 tab menu (design 8.3.4-1).
  if (info.project.name === "phone") {
    await chair.getByRole("button", { name: "위원회" }).click();
    await chair.getByRole("menuitem", { name: "등록 승인" }).click();
  } else {
    await chair.getByRole("link", { name: "등록 승인" }).first().click();
  }
  await expect(chair.getByRole("heading", { name: "등록 승인" })).toBeVisible();
  const card = chair.locator(".card", { has: chair.getByRole("heading", { name: new RegExp(accountId) }) });
  await expect(card).toContainText(`${loginId} (로그인 메일)`);
  await card.locator("select").first().selectOption("대면으로 확인");
  await expect(card.locator("select").nth(1)).toHaveValue(loginId);
  const approvedAt = Date.now();
  await card.getByRole("button", { name: "승인" }).click();
  // The list reloads after the decision and the card is re-keyed by status, so the flash line may already be gone;
  // the approved card then says where the link went.
  await expect(card.getByText(`${loginId}로 링크를 보냈습니다`)).toBeVisible();

  const mail = await readMail({ type: "registration_approved", address: loginId, after: approvedAt });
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

  // Login with the full address and the new password; the login mail is a verified notify email (no prompt).
  const account: E2EAccount = { accountId, loginId, uid: "", password, accountType: "dept", scopeCode: "2.3", label: accountId, holderName, notifyEmail: loginId };
  await login(page, account);
  const emails = await db.collection(`users/${accountId}/notifyEmails`).get();
  expect(emails.docs.map((d) => [d.get("email"), d.get("status"), d.get("loginMail") ?? false])).toEqual([[loginId, "verified", true]]);
});

test("stopped registration (no settings/registration) sends no code and answers the same way", async ({ page }, info) => {
  const { accountId, loginId } = await newUnregisteredAccount(`stop${info.project.name}`);
  const ref = db.doc("settings/registration");
  const saved = (await ref.get()).data();
  await ref.delete();
  try {
    const since = Date.now();
    const step = await startFirstLogin(page, loginId, accountId);
    await page.locator("#il-code").fill("123456");
    await step.getByRole("button", { name: "확인", exact: true }).click();
    await expect(step.getByText(BAD_CODE)).toBeVisible();
    // Give the (non-)mail a moment to appear: nothing may be queued for the login mail.
    await page.waitForTimeout(2000);
    expect(await countCodeMails("initial_login_code", loginId, since)).toBe(0);
    expect((await db.doc(`users/${accountId}`).get()).get("currentInitialChallengeId")).toBeNull();
  } finally {
    if (saved) await ref.set(saved);
  }
  // Back on (dev_open): the same login now sends the code.
  const since2 = Date.now();
  await startFirstLogin(page, loginId, accountId);
  expect(await mailCode("initial_login_code", loginId, since2)).toMatch(/^\d{6}$/);
});
