// Scenario 4: the same receipt picture in a new claim is refused with the duplicate message on its card
// (design.md 6.8 ① same file).
import { expect, test } from "@playwright/test";
import { clearRateLimits, db } from "../helpers/admin";
import { COMMITTEE } from "../helpers/accounts";
import {
  fillForm,
  pastDate,
  randomAmount,
  randomMerchant,
  receiptCard,
  reviewAndSubmit,
  startClaim,
  submitNewClaim,
  uniqueEmail,
} from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";

test.beforeEach(async () => clearRateLimits());

test("same JPEG in a new claim shows the duplicate message on the card", async ({ page }, info) => {
  const email = uniqueEmail(`s4-${info.project.name}`);
  const file = await receiptJpeg("s4-dup");
  const claimant = { nameKo: "최중복", nameEn: "JUNGBOK CHOI", phone: "213-555-0104" };
  await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [{ file, date: pastDate(9), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "첫 청구" }],
    claimant,
  });

  // Same picture, different date / amount / merchant: only the file matches.
  await startClaim(page, email);
  const other = { file, date: pastDate(10), merchant: randomMerchant("Walmart"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "같은 사진" };
  const claimsBefore = (await db.collection("claims").count().get()).data().count;
  const total = await fillForm(page, { email, committee: COMMITTEE.code, dept: COMMITTEE.deptCode, receipts: [other], claimant });
  await reviewAndSubmit(page, { nameEn: claimant.nameEn, total });

  // Back on the form with the notice and the message on the card; nothing was created.
  await expect(page.getByText("이미 청구된 영수증과 겹치는 카드가 있습니다.")).toBeVisible({ timeout: 60_000 });
  const card = receiptCard(page, 1);
  await expect(card).toHaveClass(/has-conflict/);
  await expect(card.getByText("이미 청구된 영수증 파일입니다. 이 파일을 빼야 제출할 수 있습니다.")).toBeVisible();
  await expect(card.getByPlaceholder("예: Costco")).toHaveValue(other.merchant); // form kept
  expect((await db.collection("claims").count().get()).data().count).toBe(claimsBefore);
});
