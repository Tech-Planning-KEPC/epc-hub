// Scenario 8: receipt photo buttons (design.md 8.1 사진 (문서 스캔 방식, 1.14)). Only [영수증 스캔] and
// [사진첩/파일에서 고르기] exist ([사진 찍기] is gone); a photo picked from files opens the crop editor, and picking
// several photos shows the editor once per photo, in order.
import { expect, test } from "@playwright/test";
import { clearRateLimits } from "../helpers/admin";
import { COMMITTEE } from "../helpers/accounts";
import { chooseDepartment, finishScan, receiptCard, scannerDialog, startClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";

test.beforeEach(async () => clearRateLimits());

test("picked photos open the crop editor one by one; no [사진 찍기] button", async ({ page }, info) => {
  await startClaim(page, uniqueEmail(`s8-${info.project.name}`));
  await chooseDepartment(page, COMMITTEE.code, COMMITTEE.deptCode);
  const card = receiptCard(page, 1);

  await expect(card.getByRole("button", { name: "영수증 스캔" })).toBeVisible();
  await expect(card.getByRole("button", { name: "사진첩/파일에서 고르기" })).toBeVisible();
  await expect(card.getByRole("button", { name: "사진 찍기" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: /컬러로 보관/ })).toHaveCount(0);

  // One photo: the editor opens with the cropped result and the corner tools.
  await card.locator('input[type="file"][multiple]').setInputFiles(await receiptJpeg("s8-one"));
  const dlg = scannerDialog(page);
  await expect(dlg).toBeVisible();
  await expect(dlg.getByRole("button", { name: "모서리 조정" })).toBeVisible({ timeout: 30_000 });
  await expect(dlg.getByRole("button", { name: "다시 고르기" })).toBeVisible();
  await dlg.getByRole("button", { name: "모서리 조정" }).click();
  await expect(dlg.getByRole("button", { name: "적용" })).toBeVisible();
  await dlg.getByRole("button", { name: "적용" }).click();
  await finishScan(page);
  await expect(dlg).toHaveCount(0);
  await expect(card.locator(".file-thumb")).toHaveCount(1);
  await expect(card.getByText("올리는 중…")).toHaveCount(0, { timeout: 30_000 });
  await expect(card.locator(".file-thumb .error")).toHaveCount(0);

  // Two photos at once: the editor comes up for each one in turn.
  await card.locator('input[type="file"][multiple]').setInputFiles([await receiptJpeg("s8-two-a"), await receiptJpeg("s8-two-b")]);
  await finishScan(page);
  await finishScan(page);
  await expect(dlg).toHaveCount(0);
  await expect(card.locator(".file-thumb")).toHaveCount(3);
  await expect(card.getByText("올리는 중…")).toHaveCount(0, { timeout: 30_000 });
  await expect(card.locator(".file-thumb .error")).toHaveCount(0);
  // Three photos is the limit for one receipt: the buttons go away.
  await expect(card.getByRole("button", { name: "사진첩/파일에서 고르기" })).toHaveCount(0);
});
