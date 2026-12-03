// Scenario 3: chair rejects with a reason; claimant edits (amount, remove one receipt, add another) and
// resubmits; the leader sees "재제출 (2회차)" (design.md 6.6, 8.1, 8.2).
import { expect, test } from "@playwright/test";
import { claimIdByNo, clearRateLimits, db, getClaim } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import {
  attachFile,
  cents,
  fmt,
  pastDate,
  randomAmount,
  randomMerchant,
  receiptCard,
  submitNewClaim,
  totalBar,
  uniqueEmail,
  verifyEmail,
} from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { linkTo, readMail } from "../helpers/mail";
import { approve, expectThumbsLoaded, login, newActor, openFromQueue, queueRow, reject } from "../helpers/staff";

test.beforeEach(async () => clearRateLimits());

test("rejection, edit and resubmit as round 2", async ({ page, browser }, info) => {
  const email = uniqueEmail(`s3-${info.project.name}`);
  const r1 = { file: await receiptJpeg("s3-a"), date: pastDate(6), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "성찬 준비" };
  const r2 = { file: await receiptJpeg("s3-b"), date: pastDate(7), merchant: randomMerchant("Vons"), amount: randomAmount(), itemCode: COMMITTEE.itemCode2, description: "운영비" };
  const { claimNo } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [r1, r2],
    claimant: { nameKo: "박반려", nameEn: "BANRYEO PARK", phone: "213-555-0103" },
  });
  const claimId = await claimIdByNo(claimNo);

  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNo);
  await approve(leader, claimNo);

  const reason = "영수증 금액이 사용 내역과 맞지 않습니다. 확인 부탁드립니다.";
  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  await openFromQueue(chair, claimNo);
  await reject(chair, claimNo, reason);
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("rejected");

  // Claimant opens the edit link from the rejection mail.
  const mail = await readMail({ type: "claim_rejected", claimId, address: email });
  expect(mail.text).toContain(reason);
  await page.goto(linkTo(mail, "/claim/edit"));
  await expect(page.getByRole("heading", { name: "청구서 수정해서 다시 제출" })).toBeVisible();
  await expect(page.getByText(`청구 번호 ${claimNo}`)).toBeVisible();
  await verifyEmail(page, email, { fixed: true });
  await expect(page.getByText(reason)).toBeVisible();

  // Edit: new amount on receipt 1, remove receipt 2, add a new receipt.
  const newAmount1 = randomAmount();
  const card1 = receiptCard(page, 1);
  await expect(card1.getByPlaceholder("예: Costco")).toHaveValue(r1.merchant);
  await card1.getByPlaceholder("0.00").first().fill(newAmount1);
  await receiptCard(page, 2).getByRole("button", { name: "영수증 2 옵션" }).click();
  await receiptCard(page, 2).getByRole("menuitem", { name: "이 영수증 삭제" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "삭제", exact: true }).click();
  await expect(page.locator("section.receipt-card")).toHaveCount(1);
  await page.getByRole("button", { name: "+ 영수증 추가" }).click();
  const card2 = receiptCard(page, 2);
  const r3 = { file: await receiptJpeg("s3-c"), date: pastDate(8), merchant: randomMerchant("Smart Final"), amount: randomAmount() };
  await attachFile(card2, r3.file);
  await card2.locator('input[type="date"]').fill(r3.date);
  await card2.getByPlaceholder("예: Costco").fill(r3.merchant);
  await card2.getByPlaceholder("0.00").first().fill(r3.amount);
  await card2.locator(".alloc select").first().selectOption(COMMITTEE.itemCode2);
  await card2.getByPlaceholder("예: VIP 집회 다과").first().fill("새 영수증");
  const total = cents(newAmount1) + cents(r3.amount);
  await expect(totalBar(page)).toContainText(fmt(total));

  await page.getByRole("button", { name: "확인 화면으로" }).click();
  await expect(page.locator(".total-big")).toHaveText(fmt(total));
  await page.getByRole("button", { name: "다시 제출하기" }).click();
  await expect(page.getByRole("heading", { name: "다시 제출했습니다 (2회차)" })).toBeVisible({ timeout: 60_000 });

  const c = await getClaim(claimId);
  expect(c.status).toBe("dept_review");
  expect(c.round).toBe(2);
  expect(c.totalCents).toBe(total);
  expect(c.entries.map((e: any) => e.merchant)).toEqual([r1.merchant, r3.merchant]);

  // Leader sees the resubmission marked as round 2, with the round diff.
  await leader.getByRole("link", { name: "결재 대기" }).first().click();
  const row = queueRow(leader, claimNo).first();
  await expect(row.getByText("재제출 (2회차)")).toBeVisible();
  await openFromQueue(leader, claimNo);
  await expect(leader.locator(".wf-detail-pane").getByText("재제출 (2회차)")).toBeVisible();
  await expect(leader.getByText(`지난 반려 사유: ${reason}`)).toBeVisible();
  await expect(leader.getByText(`뺀 영수증: ${r2.date} ${r2.merchant}`)).toBeVisible();
  await expect(leader.getByText(`새 영수증: ${r3.date} ${r3.merchant}`)).toBeVisible();
  // The kept picture of receipt 1 (from round 1) and the new one both load.
  await expectThumbsLoaded(leader, 2);
});

test("edit link always asks for the email code, even on a remembered device (6.6, Q53)", async ({ page, browser }, info) => {
  const email = uniqueEmail(`s3d-${info.project.name}`);
  const { claimNo } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [{ file: await receiptJpeg("s3d"), date: pastDate(11), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "기억된 기기" }],
    claimant: { nameKo: "정기기", nameEn: "GIGI JUNG", phone: "213-555-0105" },
  });
  const claimId = await claimIdByNo(claimNo);
  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNo);
  await reject(leader, claimNo, "사용 내역을 더 자세히 적어 주세요.");

  const mail = await readMail({ type: "claim_rejected", claimId, address: email });
  await page.goto(linkTo(mail, "/claim/edit"));
  // Same browser, device remembered at the first verification (Q53), but a revision always needs a fresh code.
  await expect(page.getByRole("heading", { name: "이메일 확인" })).toBeVisible();
  await verifyEmail(page, email, { fixed: true });
  await expect(page.locator("section.receipt-card")).toHaveCount(1);
  const drafts = await db.collection("drafts").where("claimId", "==", claimId).get();
  expect(drafts.docs.map((d) => d.get("emailVerifiedBy"))).toContain("code");
});


test("editing a pending claim confirms a department approval that happened while editing", async ({ page, browser }, info) => {
  const email = uniqueEmail(`q67-edit-${info.project.name}`);
  const { claimNo } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [{ file: await receiptJpeg("q67-edit"), date: pastDate(11), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "영수증 확인" }],
    claimant: { nameKo: "김테스트", nameEn: "TEST KIM", phone: "213-555-0117" },
  });
  const claimId = await claimIdByNo(claimNo);
  const received = await readMail({ type: "claim_received", claimId, address: email });
  await page.goto(linkTo(received, "/claim/view"));
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 700 });
  const edit = page.getByRole("link", { name: "수정", exact: true });
  const cancel = page.getByRole("link", { name: "청구 취소", exact: true });
  await expect(edit).toBeVisible();
  await expect(cancel).toBeVisible();
  const left = (await edit.boundingBox())!;
  const right = (await cancel.boundingBox())!;
  expect(Math.abs(left.y - right.y)).toBeLessThan(1);
  expect(Math.abs(left.width - right.width)).toBeLessThan(1);
  expect(Math.abs(left.height - right.height)).toBeLessThan(1);
  expect(right.x).toBeGreaterThan(left.x + left.width);
  expect(right.x + right.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await edit.click();
  await verifyEmail(page, email, { fixed: true });
  await expect(receiptCard(page, 1)).toBeVisible();

  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNo);
  await approve(leader, claimNo);
  await expect.poll(async () => (await getClaim(claimId)).status).toBe("chair_review");

  await page.getByRole("button", { name: "확인 화면으로" }).click();
  await page.getByRole("button", { name: "다시 제출하기" }).click();
  await expect(page.getByText(/부장이 이미 승인했습니다/)).toBeVisible();
  expect((await getClaim(claimId)).round).toBe(1);
  await page.getByRole("button", { name: "다시 제출하기" }).click();
  await expect(page.getByRole("heading", { name: "다시 제출했습니다 (2회차)" })).toBeVisible();
  expect((await getClaim(claimId)).status).toBe("dept_review");

  await leader.getByRole("link", { name: "결재 대기" }).first().click();
  await openFromQueue(leader, claimNo);
  await expect(leader.locator(".wf-detail-pane").getByText("수정 재제출 (2회차)")).toBeVisible();
});

test("a verified my-claims list refreshes a stale link after pending-claim cancellation", async ({ page }, info) => {
  const email = uniqueEmail(`q67-cancel-${info.project.name}`);
  const { claimNo } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [{ file: await receiptJpeg("q67-cancel"), date: pastDate(12), merchant: randomMerchant("Vons"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "영수증 확인" }],
    claimant: { nameKo: "김테스트", nameEn: "TEST KIM", phone: "213-555-0118" },
  });
  const claimId = await claimIdByNo(claimNo);
  const received = await readMail({ type: "claim_received", claimId, address: email });
  await page.goto("/claim/view");
  await verifyEmail(page, email);
  await expect(page.getByText(claimNo, { exact: true })).toBeVisible();

  const secondTab = await page.context().newPage();
  await secondTab.goto(linkTo(received, "/claim/view"));
  await secondTab.getByRole("link", { name: "청구 취소", exact: true }).click();
  await verifyEmail(secondTab, email, { fixed: true });
  await secondTab.getByRole("button", { name: "청구 취소하기" }).click();
  await secondTab.getByRole("dialog").getByRole("button", { name: "취소하기", exact: true }).click();
  await expect(secondTab.getByRole("heading", { name: "청구를 취소했습니다" })).toBeVisible();

  await page.getByText(claimNo, { exact: true }).click();
  await expect(page.getByText("취소된 청구입니다.")).toBeVisible();
  await expect(page.getByRole("link", { name: "청구 취소", exact: true })).toHaveCount(0);
});
