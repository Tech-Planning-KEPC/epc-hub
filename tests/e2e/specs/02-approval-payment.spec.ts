// Scenario 2: leader → chair → finance approve, finance sends a check, claimant confirms the deposit
// (design.md 6, 8.1, 8.2).
import { expect, test } from "@playwright/test";
import { claimIdByNo, clearRateLimits, getClaim, waitFor } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { fmt, pastDate, randomLetters, randomAmount, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { linkTo, readMail } from "../helpers/mail";
import { approve, expectThumbsLoaded, login, newActor, openFromQueue, queueRow } from "../helpers/staff";

test.beforeEach(async () => clearRateLimits());

test("approval chain, check sent, claimant confirms deposit", async ({ page, browser }, info) => {
  const email = uniqueEmail(`s2-${info.project.name}`);
  const nameEn = `PAYEE ${info.project.name.toUpperCase()} ${randomLetters(5)}`;
  const { claimNo, total } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [
      { file: await receiptJpeg("s2-a"), date: pastDate(4), merchant: randomMerchant("Target"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "성찬 빵" },
      { file: await receiptJpeg("s2-b"), date: pastDate(5), merchant: randomMerchant("H Mart"), amount: randomAmount(), itemCode: COMMITTEE.itemCode2, description: "운영비" },
    ],
    claimant: { nameKo: "김청구", nameEn, phone: "213-555-0102" },
  });
  const claimId = await claimIdByNo(claimNo);

  // The leader is told by mail (approval_request) with a link to the claim.
  const req = await readMail({ type: "approval_request", claimId, address: ACCOUNTS.leader.notifyEmail });
  expect(req.links.some((l) => new URL(l).pathname === `/app/claims/${claimId}`)).toBe(true);

  // Dept leader
  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNo);
  await expect(leader.locator(".wf-summary .wf-total")).toHaveText(fmt(total));
  await expectThumbsLoaded(leader, 2);
  await approve(leader, claimNo);
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("chair_review");

  // Committee chair
  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  await openFromQueue(chair, claimNo);
  await approve(chair, claimNo);
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("finance_review");

  // Finance: approve once the duplicate-candidate scan is done
  const fin = await newActor(browser, info);
  await login(fin, ACCOUNTS.finance);
  await openFromQueue(fin, claimNo);
  await expect(fin.getByText("후보 계산 완료").first()).toBeVisible({ timeout: 60_000 });
  await approve(fin, claimNo);
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("check_pending");

  // The approval list is separate from the check-sending tools.
  await fin.goto("/app");
  await fin.getByRole("button", { name: "승인 청구서 목록", exact: true }).click();
  await expect(queueRow(fin, claimNo)).toBeVisible();
  await fin.getByRole("link", { name: "수표 메뉴로", exact: true }).click();
  await expect(fin.getByRole("heading", { name: "수표 발송과 입금" })).toBeVisible();
  const group = fin.locator(".card", { has: fin.getByText(nameEn, { exact: true }) });
  await group.locator("label", { hasText: claimNo }).locator('input[type="checkbox"]').check();
  const checkNumber = String(100000 + Math.floor(Math.random() * 800000));
  await fin.locator("#checkNumber").fill(checkNumber);
  await fin.locator("#amount").fill((total / 100).toFixed(2));
  await fin.getByRole("button", { name: `수표 발송 (${fmt(total)})` }).click();
  await expect(fin.getByText(`수표 ${checkNumber}번을 발송 처리했습니다.`)).toBeVisible();
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("check_sent");

  // Claimant: deposit link from the check_sent mail
  const paymentId = (await getClaim(claimId)).paymentId as string;
  const mail = await readMail({ type: "check_sent", paymentId, address: email });
  await page.goto(linkTo(mail, "/claim/deposit"));
  await expect(page.getByRole("heading", { name: "수표 입금 완료" })).toBeVisible();
  await expect(page.getByText(checkNumber, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "입금 완료" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "확인" }).click();
  await expect(page.getByText("입금 완료로 처리했습니다. 감사합니다.")).toBeVisible();
  await waitFor("claim deposited", async () => (await getClaim(claimId)).status === "deposited", 30_000);

  // The view link now shows 완료.
  const view = linkTo(await readMail({ type: "claim_received", claimId, address: email }), "/claim/view");
  await page.goto(view);
  await expect(page.locator(".badge", { hasText: "완료" })).toBeVisible();
});
