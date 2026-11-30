// Scenario 1: claimant submits a claim with 2 receipts and opens the view link from the mail (design.md 8.1).
import { expect, test } from "@playwright/test";
import { claimIdByNo, clearRateLimits, getClaim } from "../helpers/admin";
import { COMMITTEE } from "../helpers/accounts";
import { fmt, pastDate, randomAmount, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { linkTo, readMail } from "../helpers/mail";

test.beforeEach(async () => clearRateLimits());

test("claimant submits a claim and opens the view link", async ({ page }, info) => {
  const email = uniqueEmail(`s1-${info.project.name}`);
  const receipts = [
    { file: await receiptJpeg("s1-a"), date: pastDate(3), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "성찬 준비물" },
    { file: await receiptJpeg("s1-b"), date: pastDate(2), merchant: randomMerchant("Ralphs"), amount: randomAmount(), itemCode: COMMITTEE.itemCode2, description: "예배부 소모품" },
  ];
  const { claimNo, total } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts,
    claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0101" },
  });
  expect(claimNo).toMatch(/^\d{4}-\d+/);

  const claimId = await claimIdByNo(claimNo);
  const claim = await getClaim(claimId);
  expect(claim.status).toBe("dept_review");
  expect(claim.totalCents).toBe(total);
  expect(claim.entries).toHaveLength(2);

  // claim_received goes to the verified email with a view link.
  const mail = await readMail({ type: "claim_received", claimId, address: email });
  const view = linkTo(mail, "/claim/view");
  await page.goto(view);
  await expect(page.getByRole("heading", { name: "내 청구 확인" })).toBeVisible();
  await expect(page.getByText(claimNo, { exact: true })).toBeVisible();
  await expect(page.getByText("부장 승인 대기")).toBeVisible();
  await expect(page.getByText(`청구 합계 ${fmt(total)}`)).toBeVisible();
  await expect(page.getByText(receipts[0].merchant)).toBeVisible();
  await expect(page.getByText(receipts[1].merchant)).toBeVisible();
  // [사진 1 보기] gets a short-lived URL for the stored file (download-only by design, 10.3 Content-Disposition).
  const [urlRes] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/getMyReceiptUrl")),
    page.getByRole("button", { name: "사진 1 보기" }).first().click(),
  ]);
  expect(urlRes.status()).toBe(200);
  const { url } = (await urlRes.json()).result;
  const file = await page.request.get(url);
  expect(file.status()).toBe(200);
  expect(file.headers()["content-type"]).toContain("image/jpeg");
  expect((await file.body()).subarray(0, 2).toString("hex")).toBe("ffd8");
  await expect(page.getByText("지금은 영수증을 열 수 없습니다")).toHaveCount(0);
  // The token is removed from the address bar right after reading (10.3).
  await expect(page).not.toHaveURL(/#t=/);
});
