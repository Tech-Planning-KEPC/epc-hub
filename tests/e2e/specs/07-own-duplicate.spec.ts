// Scenario 7: own-claim duplicate check and side-by-side comparison (design.md 6.10, 8.2, 14 "본인 중복 확인·나란히
// 비교"). The same e-mail submits claim A, then starts claim B with the same date / amount / merchant (another
// picture): the card names A, the claimant picks [계속 청구] with a reason and submits; the dept leader sees the
// 본인 중복 의심 banner, opens [나란히 비교] from [중복 비교], then closes it and rejects from the claim details.
// When A is cancelled the comparison says it is no longer available. settings/features.ownDuplicateCheck is switched on
// for this file only (restored afterwards).
import { expect, test, type Page } from "@playwright/test";
import { claimIdByNo, clearRateLimits, db, getClaim } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import {
  chooseDepartment,
  fillClaimant,
  fillReceipt,
  pastDate,
  randomAmount,
  randomMerchant,
  receiptCard,
  reviewAndSubmit,
  startClaim,
  submitNewClaim,
  uniqueEmail,
  verifyEmail,
  type ClaimantInfo,
  type ReceiptInput,
} from "../helpers/claimant";
import { withEmulatorAppCheck } from "../helpers/appCheck";
import { receiptJpeg } from "../helpers/images";
import { linkTo, readMail } from "../helpers/mail";
import { login, newActor, openFromQueue, reject } from "../helpers/staff";

const features = () => db.doc("settings/features");
let savedFlag: unknown;

test.beforeAll(async () => {
  savedFlag = (await features().get()).get("ownDuplicateCheck");
  await features().set({ ownDuplicateCheck: true }, { merge: true });
});
test.afterAll(async () => {
  await features().set({ ownDuplicateCheck: savedFlag === undefined ? false : savedFlag }, { merge: true });
});
test.beforeEach(async () => clearRateLimits());

const CONTINUE_REASON = "같은 날 같은 가게에서 같은 금액을 두 번 결제했습니다.";

/** Claim A, then claim B with the same date / amount / merchant through [계속 청구]. Returns both numbers. */
async function submitPair(page: Page, tag: string): Promise<{ claimNoA: string; claimNoB: string; email: string; claimant: ClaimantInfo }> {
  const email = uniqueEmail(tag);
  const claimant = { nameKo: "오중복", nameEn: "JUNGBOK OH", phone: "213-555-0107" };
  const same = { date: pastDate(12), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode };
  const a: ReceiptInput = { ...same, file: await receiptJpeg(`${tag}-a`), description: "첫 청구" };
  const { claimNo: claimNoA } = await submitNewClaim(page, { email, committee: COMMITTEE.code, dept: COMMITTEE.deptCode, receipts: [a], claimant });

  // Claim B: another picture, same date / amount / merchant. checkOwnDuplicates always enforces App Check.
  await withEmulatorAppCheck(page, ["checkOwnDuplicates"]);
  await startClaim(page, email);
  await chooseDepartment(page, COMMITTEE.code, COMMITTEE.deptCode);
  const card = receiptCard(page, 1);
  await fillReceipt(card, { ...same, file: await receiptJpeg(`${tag}-b`), description: "두 번째 결제" });
  const notice = card.locator(".own-dup-notice");
  await expect(notice).toContainText(`이전에 청구한 ${claimNoA}`, { timeout: 30_000 });
  await expect(notice).toContainText("날짜·상호·금액이 같습니다");
  await notice.getByRole("button", { name: "계속 청구" }).click();
  await card.getByPlaceholder("예: 같은 영수증의 나머지 금액을 다른 부서에 청구합니다").fill(CONTINUE_REASON);
  await fillClaimant(page, claimant);
  const total = Math.round(Number(same.amount) * 100);
  await reviewAndSubmit(page, { nameEn: claimant.nameEn, total });
  const done = page.locator(".done-card");
  await expect(done.getByRole("heading", { name: "제출했습니다" })).toBeVisible({ timeout: 60_000 });
  const claimNoB = (await done.locator(".total-big").textContent())!.trim();
  expect(claimNoB).not.toBe(claimNoA);
  return { claimNoA, claimNoB, email, claimant };
}

/** The leader's view of B: banner + receipt line naming A + the reason. */
async function expectOwnDupMarks(leader: Page, claimNoA: string) {
  await expect(leader.locator(".wf-own-dup-banner")).toContainText("본인 중복 의심 영수증 1개");
  const line = leader.locator(".wf-own-dup").first();
  await expect(line).toContainText("같은 청구자의 이전 청구와 날짜·상호·금액이 같습니다.");
  await expect(line).toContainText(`이전 청구 ${claimNoA}`);
  await expect(line).toContainText(CONTINUE_REASON);
  await expect(line.getByRole("button", { name: "나란히 비교" })).toHaveCount(0);
}

test("own duplicate: notice, continue with reason, leader compares side by side and rejects", async ({ page, browser }, info) => {
  const { claimNoA, claimNoB } = await submitPair(page, `s7-${info.project.name}`);
  const claimIdB = await claimIdByNo(claimNoB);

  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNoB);
  await expectOwnDupMarks(leader, claimNoA);
  const openComparison = leader.getByRole("button", { name: "중복 비교", exact: true });
  const compareReceipt = leader.getByRole("region", { name: "본인 중복 의심 영수증" })
    .getByRole("button", { name: "나란히 비교", exact: true });
  if (await openComparison.getAttribute("aria-expanded") === "false") await openComparison.click();
  await compareReceipt.click();

  const cmp = leader.getByRole("dialog", { name: "나란히 비교" });
  await expect(cmp).toBeVisible();
  await expect(cmp.getByLabel(`이 청구 ${claimNoB}`)).toBeVisible();
  await expect(cmp.getByLabel(`이전 청구 ${claimNoA}`)).toBeVisible();
  const imgs = cmp.locator(".wf-compare-side img");
  await expect(imgs).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    await expect.poll(() => imgs.nth(i).evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }

  await expect(cmp.getByRole("button", { name: "반려", exact: true })).toHaveCount(0);
  const close = cmp.getByRole("button", { name: "닫기", exact: true });
  await expect(close).toBeInViewport();
  await close.click();
  await expect(cmp).toBeHidden();
  await expect(compareReceipt).toBeFocused();

  const finance = await newActor(browser, info);
  await login(finance, ACCOUNTS.finance);
  await finance.goto(`/app/claims/${claimIdB}`);
  await expect(finance.getByRole("button", { name: "나란히 비교", exact: true })).toHaveCount(0);
  await finance.getByRole("link", { name: "중복 비교", exact: true }).click();
  await finance.getByRole("region", { name: "본인 중복 의심 영수증" })
    .getByRole("button", { name: "나란히 비교", exact: true }).click();
  const financeCompare = finance.getByRole("dialog", { name: "나란히 비교" });
  await expect(financeCompare.getByLabel(`이전 청구 ${claimNoA}`)).toBeVisible();
  await financeCompare.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(financeCompare).toBeHidden();

  await reject(leader, claimNoB, `같은 영수증의 중복 청구로 보입니다(이전 청구 ${claimNoA})`);
  await expect.poll(async () => (await getClaim(claimIdB)).status).toBe("rejected");
  expect((await getClaim(claimIdB)).rejection?.reason).toContain(claimNoA);
});

test("own duplicate: comparison is unavailable once the earlier claim is cancelled", async ({ page, browser }, info) => {
  const { claimNoA, claimNoB, email } = await submitPair(page, `s7c-${info.project.name}`);
  const claimIdA = await claimIdByNo(claimNoA);

  // The leader rejects A; the claimant cancels A from the rejection mail's cancel link.
  const leader = await newActor(browser, info);
  await login(leader, ACCOUNTS.leader);
  await openFromQueue(leader, claimNoA);
  await reject(leader, claimNoA, "다시 청구할 필요가 없는지 확인해 주세요.");
  const mail = await readMail({ type: "claim_rejected", claimId: claimIdA, address: email });
  await page.goto(linkTo(mail, "/claim/cancel"));
  await expect(page.getByRole("heading", { name: "청구 취소" })).toBeVisible();
  await verifyEmail(page, email, { fixed: true });
  await page.getByRole("button", { name: "청구 취소하기" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "취소하기" }).click();
  await expect(page.getByRole("heading", { name: "청구를 취소했습니다" })).toBeVisible();
  await expect.poll(async () => (await getClaim(claimIdA)).status).toBe("cancelled");

  // B still carries the mark, but the comparison can no longer show A's receipt.
  await openFromQueue(leader, claimNoB);
  await expectOwnDupMarks(leader, claimNoA);
  const openComparison = leader.getByRole("button", { name: "중복 비교", exact: true });
  const compareReceipt = leader.getByRole("region", { name: "본인 중복 의심 영수증" })
    .getByRole("button", { name: "나란히 비교", exact: true });
  if (await openComparison.getAttribute("aria-expanded") === "false") await openComparison.click();
  await compareReceipt.click();
  const cmp = leader.getByRole("dialog", { name: "나란히 비교" });
  await expect(cmp.getByText("이전 영수증을 더 이상 비교할 수 없습니다.")).toBeVisible();
  await expect(cmp.locator(".wf-compare-side img")).toHaveCount(0);
  await expect(cmp.getByRole("button", { name: "반려" })).toHaveCount(0);
  await cmp.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(cmp).toBeHidden();
});
