// Walks the real screens once and saves screenshots for the user guide deck (SHOTS dir). Not a test.
import { expect, test, type Page } from "@playwright/test";
import { claimIdByNo, clearRateLimits, getClaim } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { chooseDepartment, fillClaimant, finishScan, pastDate, receiptCard, scannerDialog } from "../helpers/claimant";
import { claimantEmailCode, linkTo, readMail } from "../helpers/mail";
import { approve, login, newActor, openFromQueue } from "../helpers/staff";
import { realisticReceipt } from "./receipt";

const OUT = process.env.SHOTS ?? "screens";
const shot = (p: Page, name: string) => p.screenshot({ path: `${OUT}/${name}.png` });
/** Element shots: hide the sticky total bar so it does not cover the element. */
const hideBar = (p: Page, hide: boolean) =>
  p.evaluate((h) => document.querySelectorAll<HTMLElement>(".claim-total-bar").forEach((el) => (el.style.visibility = h ? "hidden" : "")), hide);

test.beforeEach(async () => clearRateLimits());

test("guide screens", async ({ page, browser }, info) => {
  const email = `hong${Date.now() % 100000}@example.com`;
  const date = pastDate(2);
  // Different cents every run, so the submit-time duplicate check (date + merchant + amount) never fires.
  const napkinsCents = 200 + Math.floor(Math.random() * 700);
  const napkins = (napkinsCents / 100).toFixed(2);
  const total = ((1299 + 949 + 1899 + napkinsCents) / 100).toFixed(2);

  // 1. Home
  await page.goto("/");
  await shot(page, "c01-home");
  await page.getByRole("link", { name: "지출 청구서 작성하기" }).click();

  // 2. Email + code
  const box = page.locator(".card", { has: page.getByRole("heading", { name: "이메일 확인" }) });
  await expect(box).toBeVisible();
  await page.locator("#cl-email").fill(email);
  await shot(page, "c02-email");
  const since = Date.now();
  await box.getByRole("button", { name: /확인 코드 받기|코드 다시 받기/ }).click();
  await expect(box.getByText("6자리 코드를 보냈어요")).toBeVisible();
  const code = await claimantEmailCode(email, since);
  await page.locator("#cl-code").fill(code);
  await shot(page, "c03-code");
  await box.getByRole("button", { name: "확인", exact: true }).click();
  await expect(page.locator("#cl-committee")).toBeVisible();

  // 3. Department
  await chooseDepartment(page, COMMITTEE.code, COMMITTEE.deptCode);
  await shot(page, "c04-dept");

  // 4. Receipt: crop editor, then the filled card
  const card = receiptCard(page, 1);
  await card.scrollIntoViewIfNeeded();
  await hideBar(page, true);
  await card.screenshot({ path: `${OUT}/c05-receipt-empty.png` });
  await hideBar(page, false);
  const photo = await realisticReceipt({
    store: "COSTCO WHOLESALE",
    date,
    lines: [["BOTTLED WATER", "12.99"], ["PAPER CUPS", "9.49"], ["SNACK BOX", "18.99"], ["NAPKINS", napkins]],
    total,
  });
  await card.locator('input[type="file"][multiple]').setInputFiles(photo);
  const dlg = scannerDialog(page);
  await expect(dlg.getByRole("button", { name: "완료" })).toBeEnabled({ timeout: 30_000 });
  await page.waitForTimeout(800);
  await shot(page, "c06-scan");
  await finishScan(page);
  await expect(dlg).toHaveCount(0);
  await expect(card.getByText("올리는 중…")).toHaveCount(0, { timeout: 30_000 });
  await card.locator('input[type="date"]').fill(date);
  await card.getByPlaceholder("예: Costco").fill("Costco");
  await card.getByPlaceholder("0.00").first().fill(total);
  await card.locator(".alloc select").first().selectOption(COMMITTEE.itemCode);
  await card.getByPlaceholder("예: VIP 집회 다과").first().fill("주일 예배 다과");
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await hideBar(page, true);
  await card.screenshot({ path: `${OUT}/c07-receipt-filled.png` });

  // 5. Claimant info + how to receive
  await fillClaimant(page, { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0101" });
  const who = page.locator('section[aria-label="청구인 정보"]');
  await who.scrollIntoViewIfNeeded();
  await who.screenshot({ path: `${OUT}/c08-claimant.png` });
  await hideBar(page, false);

  // 6. Review, submit, done
  await page.getByRole("button", { name: "확인 화면으로" }).click();
  await expect(page.locator(".total-big")).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, "c09-review");
  await page.screenshot({ path: `${OUT}/c09-review-full.png`, fullPage: true });
  await page.getByRole("button", { name: "제출하기" }).click();
  const done = page.locator(".done-card");
  await expect(done.getByRole("heading", { name: "제출했습니다" })).toBeVisible({ timeout: 60_000 });
  const claimNo = (await done.locator(".total-big").textContent())!.trim();
  await shot(page, "c10-done");

  // 7. View page from the mail link
  const claimId = await claimIdByNo(claimNo);
  const mail = await readMail({ type: "claim_received", claimId, address: email });
  await page.goto(linkTo(mail, "/claim/view"));
  await expect(page.getByRole("heading", { name: "내 청구 확인" })).toBeVisible();
  await page.waitForTimeout(800);
  await shot(page, "c11-view");

  // 8. Staff: login, queue, detail, approve dialog
  const leader = await newActor(browser, info);
  await leader.goto("/login");
  await leader.locator("#login-id").fill(ACCOUNTS.leader.loginId);
  await leader.getByRole("button", { name: "다음" }).click();
  await leader.locator("#login-pw").fill("password");
  await shot(leader, "s01-login");
  await login(leader, ACCOUNTS.leader);
  await expect(leader.locator("a.list-item").first()).toBeVisible();
  await shot(leader, "s02-queue");
  await openFromQueue(leader, claimNo);
  await leader.waitForTimeout(1500);
  await shot(leader, "s03-detail");
  await leader.screenshot({ path: `${OUT}/s03-detail-full.png`, fullPage: true });
  await leader.locator(".wf-detail-actions").getByRole("button", { name: "반려" }).click();
  await leader.getByRole("dialog").locator("#wf-reason").fill("영수증 날짜가 잘 안 보입니다. 다시 찍어 주세요.");
  await shot(leader, "s05-reject");
  await leader.getByRole("dialog").getByRole("button", { name: "취소" }).click();
  await leader.locator(".wf-detail-actions").getByRole("button", { name: "승인" }).click();
  await expect(leader.getByRole("dialog")).toBeVisible();
  await shot(leader, "s04-approve");
  await leader.getByRole("dialog").getByRole("button", { name: "승인하기" }).click();
  await expect(leader.getByText(`${claimNo} 승인했습니다.`)).toBeVisible();

  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  await openFromQueue(chair, claimNo);
  await approve(chair, claimNo);

  // 9. Finance (desktop): approve and send a check
  const ctx = await browser.newContext({ baseURL: info.project.use.baseURL, viewport: { width: 1280, height: 800 }, locale: "ko-KR", timezoneId: "America/Los_Angeles" });
  const fin = await ctx.newPage();
  await login(fin, ACCOUNTS.finance);
  await openFromQueue(fin, claimNo);
  await expect(fin.getByText("후보 계산 완료").first()).toBeVisible({ timeout: 60_000 });
  await fin.waitForTimeout(1000);
  await shot(fin, "f01-detail");
  await approve(fin, claimNo);
  await fin.getByRole("link", { name: "수표 발송", exact: true }).click();
  await expect(fin.getByRole("heading", { name: "수표 발송과 입금" })).toBeVisible();
  const group = fin.locator(".card", { has: fin.getByText("GILDONG HONG", { exact: true }) });
  await group.locator("label", { hasText: claimNo }).locator('input[type="checkbox"]').check();
  const checkNo = String(102000 + Math.floor(Math.random() * 900));
  await fin.locator("#checkNumber").fill(checkNo);
  await fin.locator("#amount").fill(total);
  await shot(fin, "f02-check");
  await fin.getByRole("button", { name: /수표 발송 \(/ }).click();
  await expect(fin.getByText(`수표 ${checkNo}번을 발송 처리했습니다.`)).toBeVisible();

  // 10. Claimant: deposit
  const paymentId = (await getClaim(claimId)).paymentId as string;
  const m2 = await readMail({ type: "check_sent", paymentId, address: email });
  await page.goto(linkTo(m2, "/claim/deposit"));
  await expect(page.getByRole("heading", { name: "수표 입금 완료" })).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, "c12-deposit");
});
