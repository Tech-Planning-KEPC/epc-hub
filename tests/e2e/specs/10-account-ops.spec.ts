// Scenario 10: account management overhaul (design.md 9.14):
//   - admin [기본 비밀번호로 변경] -> the holder logs in with the default password -> forced change screen with the
//     transfer code (9.14.2, 9.14.10 A; the emulator project is not a dev project, so the change is forced),
//   - chair delegation: redirect an ACTIVE dept to another leader, pending claim moves, release returns it (9.14.1),
//   - self password reset with a code to the login personal email (9.14.8).
// The admin step runs the server handler directly (admin screens need a TOTP sign-in and are not driven here).
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { adminRequest, claimIdByNo, clearRateLimits, db, fnLib, getClaim, seedStaffAccount, waitFor } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE, loginIdOf } from "../helpers/accounts";
import { pastDate, randomAmount, randomLetters, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { mailCode } from "../helpers/mail";
import { login, newActor, queueRow, submitLogin } from "../helpers/staff";

test.beforeEach(async () => clearRateLimits());

const ADMIN = { accountId: "admin-9", uid: "e2e-uid-admin-9" };
const DEFAULT_PASSWORD = process.env.ACCOUNT_DEFAULT_PASSWORD ?? "epc123";
const tag = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e3)}`;

async function seedAdmin() {
  await seedStaffAccount({ ...ADMIN, accountType: "admin", scopeCode: null, label: "관리자", holderName: "E2E 관리자", loginId: loginIdOf(ADMIN.accountId) });
}

/** A dept account of this spec only (not a department leader), active with a known password. */
async function ownAccount(prefix: string, password: string) {
  const accountId = `e2e-${prefix}-${tag()}`;
  const a = { accountId, uid: `uid-${accountId}`, accountType: "dept" as const, scopeCode: "2.3", label: accountId, holderName: `홍${prefix}`, loginId: loginIdOf(accountId), password };
  await seedStaffAccount(a);
  return a;
}

test("admin default password, then the forced change with the transfer code", async ({ page, browser }, info) => {
  await seedAdmin();
  const a = await ownAccount("mc", "Old-pass-2026!");
  const { adminSetPasswordsDef } = fnLib("accounts/adminPasswords.js");
  const r = await adminSetPasswordsDef.handler(adminRequest({ accountIds: [a.accountId], mode: "default", requestId: randomUUID() }, ADMIN.uid));
  const row = r.results.find((x: any) => x.accountId === a.accountId);
  expect(row.outcome).toBe("success");
  expect(row.transferCode).toMatch(/^\d{4}-?\d{4}$/);

  // The old password no longer works; the default one opens only the change screen.
  await submitLogin(page, a.loginId, "Old-pass-2026!");
  await expect(page.getByText("아이디 또는 비밀번호가 맞지 않습니다.")).toBeVisible();
  await submitLogin(page, a.loginId, DEFAULT_PASSWORD);
  await expect(page).toHaveURL(/\/password\/must-change/);
  await expect(page.getByRole("heading", { name: "비밀번호 바꾸기" })).toBeVisible();
  // Business screens are closed to this login.
  await page.goto("/app");
  await expect(page).toHaveURL(/\/password\/must-change/);

  // No personal email: the transfer code is the only proof. A wrong code is refused.
  await expect(page.locator("#mc-transfer-code")).toBeVisible();
  const newPassword = `Mc-pass-${randomLetters(6)}!`;
  await page.locator("#mc-transfer-code").fill(row.transferCode === "00000000" ? "11111111" : "00000000");
  await page.locator("#np1").fill(newPassword);
  await page.locator("#np2").fill(newPassword);
  await page.getByRole("button", { name: "비밀번호 바꾸기" }).click();
  await expect(page.locator(".error, [role=alert]").first()).toBeVisible();
  await page.locator("#mc-transfer-code").fill(row.transferCode);
  await page.locator("#np1").fill(newPassword);
  await page.locator("#np2").fill(newPassword);
  await page.getByRole("button", { name: "비밀번호 바꾸기" }).click();
  // 9.10.2 D7 (1.26): the screen logs in as the new uid itself (address from the done answer, no login id needed)
  // and opens 결재 대기.
  await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible({ timeout: 60_000 });
  const u = (await db.doc(`users/${a.accountId}`).get()).data()!;
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("epcStaffAuth") ?? "null")?.uid)).toBe(u.authUid);

  // The new password also works on the login screen (another browser).
  const other = await newActor(browser, info);
  await login(other, { ...a, password: newPassword });
  await other.context().close();
  const l = (await db.doc(`authAccounts/${u.authUid}`).get()).data()!;
  expect(l.mustChange ?? false).toBe(false);
  expect(l.origin).toBe("self_change");
});

test("chair delegation of an active dept: pending claim moves, release returns it", async ({ page, browser }, info) => {
  const { claimNo } = await submitNewClaim(page, {
    email: uniqueEmail(`s10-${info.project.name}`),
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [{ file: await receiptJpeg("s10-a"), date: pastDate(3), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "위임 시험" }],
    claimant: { nameKo: "김위임", nameEn: `DELEGATE ${randomLetters(5)}`, phone: "213-555-0110" },
  });
  const claimId = await claimIdByNo(claimNo);
  await expect.poll(async () => (await getClaim(claimId)).assignee?.accountId).toBe(ACCOUNTS.leader.accountId);

  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  if (info.project.name === "phone") await chair.setViewportSize({ width: 320, height: 700 });
  await chair.goto("/app/committee");
  await expect(chair.getByRole("heading", { name: "부장 결재 위임", level: 1 })).toBeVisible();
  const row = chair.getByRole("article", { name: `${COMMITTEE.deptCode} ` });
  try {
    await row.getByRole("button", { name: "위임 설정" }).click();
    const dlg = chair.getByRole("dialog");
    await expect(dlg.getByText("위임 기간에는 이 부서의 결재 요청이", { exact: false })).toBeVisible();
    await dlg.locator("select").selectOption({ label: `미디어부 · ${ACCOUNTS.media.holderName}` });
    await dlg.getByPlaceholder(/예:/).fill("부장 해외 출장 (E2E)");
    await expect(dlg.getByLabel("대기 중인 건도 넘기기")).toBeChecked();
    await dlg.getByRole("button", { name: "위임 설정", exact: true }).click();
    await expect(chair.getByText("대기 중이던 청구도 곧 넘어갑니다.", { exact: false })).toBeVisible();
    await expect.poll(async () => (await db.doc(`departments/${COMMITTEE.deptCode}`).get()).get("redirect.kind")).toBe("delegation");
    await waitFor("claim moved to the delegate", async () => (await getClaim(claimId)).assignee?.accountId === ACCOUNTS.media.accountId);

    // The delegate sees it in 결재 대기.
    const media = await newActor(browser, info);
    await login(media, ACCOUNTS.media);
    await expect(queueRow(media, claimNo).first()).toBeVisible();

    // Release with [넘어간 대기 건 되돌리기] on.
    await chair.reload();
    await row.getByRole("button", { name: "위임 관리" }).click();
    await expect(dlg.getByText("현재 위임 · 미디어부")).toBeVisible();
    await dlg.getByRole("button", { name: "위임 해제" }).click();
    const releaseReason = dlg.getByLabel("해제 사유 (5자 이상)");
    await expect(releaseReason).toBeFocused();
    await expect(dlg.getByLabel("대신 맡을 부장")).toHaveCount(0);
    await expect(dlg.getByLabel("넘어간 대기 건 되돌리기")).toBeChecked();
    await releaseReason.fill("출장에서 돌아옴 (E2E)");
    await dlg.getByRole("button", { name: "위임 해제" }).click();
    await expect(chair.getByText("위임을 해제했습니다.", { exact: false })).toBeVisible();
    await waitFor("claim returned to the leader", async () => (await getClaim(claimId)).assignee?.accountId === ACCOUNTS.leader.accountId);
  } finally {
    // Never leave 2.1 redirected for the other scenarios.
    const d = await db.doc(`departments/${COMMITTEE.deptCode}`).get();
    if (d.get("redirect")) await d.ref.update({ redirect: null });
  }
});

test("self password reset with a code to the login personal email", async ({ page }) => {
  const a = await ownAccount("sr", "Before-pass-2026!");
  const personal = `self-${a.accountId}@e2e.example.com`;
  const { prepareSetActiveAliasTx } = fnLib("accounts/addressReservations.js");
  await db.runTransaction(async (tx) => {
    const r = await prepareSetActiveAliasTx(tx, { accountId: a.accountId, address: personal });
    if (!r.ok) throw new Error(r.reason);
    r.apply();
  });
  // As if set at registration (changedAt null): a holder change within 72 hours blocks self reset (9.14.10 G).
  await db.doc(`users/${a.accountId}`).update({ "loginAlias.changedAt": null });

  await page.goto("/login");
  await page.getByRole("link", { name: "비밀번호를 잊으셨나요?" }).click();
  await expect(page.getByRole("heading", { name: "비밀번호를 잊으셨나요?" })).toBeVisible();
  // The §9.7 approver request stays reachable as the fallback.
  await expect(page.getByRole("link", { name: "승인자에게 재설정 요청하기" })).toBeVisible();
  await page.locator("#sr-address").fill(personal);
  const since = Date.now();
  await page.getByRole("button", { name: "확인 코드 받기" }).click();
  await expect(page.getByText("입력한 정보가 맞으면 등록된 개인 이메일로 확인 코드를 보냈습니다.")).toBeVisible();
  const code = await mailCode("self_reset_code", personal, since);
  await page.locator("#sr-code").fill(code);
  await page.getByRole("button", { name: "확인", exact: true }).click();
  const newPassword = `Self-pass-${randomLetters(6)}!`;
  await page.locator("#sr-pw1").fill(newPassword);
  await page.locator("#sr-pw2").fill(newPassword);
  await page.getByRole("button", { name: "비밀번호 바꾸기" }).click();
  await expect(page).toHaveURL(/\/login$/, { timeout: 60_000 });
  await expect(page.getByText("비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요.")).toBeVisible();

  // The new password works with the personal email as the login id; the old one does not.
  await submitLogin(page, personal, "Before-pass-2026!");
  await expect(page.getByText("아이디 또는 비밀번호가 맞지 않습니다.")).toBeVisible();
  await login(page, { ...a, password: newPassword }, { loginId: personal });
});
