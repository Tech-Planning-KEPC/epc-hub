// Scenario 8: receipt photo buttons and the scanner (design.md 8.1 사진, Q55). Only [영수증 스캔] and
// [사진첩/파일에서 고르기] exist. A picked photo opens the scanner straight in the corner editor (no [모서리 조정]
// button) with [원래 사진 보기] [다시 고르기] [다음 장 추가] [완료]. Once a card has a photo the two tiles go away
// (one card = one receipt); more pages come from [다음 장 추가]; removing the photos brings the tiles back.
import { expect, test } from "@playwright/test";
import { clearRateLimits } from "../helpers/admin";
import { COMMITTEE } from "../helpers/accounts";
import { chooseDepartment, finishScan, receiptCard, scannerDialog, startClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";

test.beforeEach(async () => clearRateLimits());

test("scanner opens in the corner editor; next page from the album; tiles hidden while the card has photos", async ({ page }, info) => {
  await startClaim(page, uniqueEmail(`s8-${info.project.name}`));
  await chooseDepartment(page, COMMITTEE.code, COMMITTEE.deptCode);
  const card = receiptCard(page, 1);

  await expect(card.getByRole("button", { name: "영수증 스캔" })).toBeVisible();
  await expect(card.getByRole("button", { name: "사진첩/파일에서 고르기" })).toBeVisible();
  await expect(card.getByRole("button", { name: "사진 찍기" })).toHaveCount(0);

  // One photo: the corner editor is the default view.
  await card.locator('input[type="file"][multiple]').setInputFiles(await receiptJpeg("s8-one"));
  const dlg = scannerDialog(page);
  await expect(dlg.getByRole("button", { name: "완료" })).toBeEnabled({ timeout: 30_000 });
  await expect(dlg.getByRole("button", { name: "모서리 조정" })).toHaveCount(0);
  await expect(dlg.getByRole("button", { name: "원래 사진 보기" })).toBeVisible();
  await expect(dlg.getByRole("button", { name: "다시 고르기" })).toBeVisible();
  await dlg.getByRole("button", { name: "원래 사진 보기" }).click();
  await dlg.getByRole("button", { name: "모서리 보기" }).click();
  const outline = dlg.locator("polygon");
  const initial = await outline.getAttribute("points");
  const corner = dlg.getByRole("button", { name: /^왼쪽 위 모서리/ });
  await corner.focus();
  await corner.press("ArrowRight");
  await corner.press("ArrowDown");
  await expect(outline).not.toHaveAttribute("points", initial!);
  const [tl, tr, br, bl] = (await outline.getAttribute("points"))!.split(" ").map((point) => point.split(","));
  expect([tl[1], tr[0], br[1], bl[0]]).toEqual([tr[1], br[0], bl[1], tl[0]]);
  expect(br.join(",")).toBe(initial!.split(" ")[2]);
  const selected = await outline.getAttribute("points");
  const original = dlg.getByLabel("원래 사진", { exact: true });
  const originalWidth = await original.evaluate((canvas: HTMLCanvasElement) => canvas.width);
  await dlg.getByRole("button", { name: "자른 영역 보기", exact: true }).click();
  const cropped = dlg.getByLabel("자른 영수증 미리보기", { exact: true });
  await expect(cropped).toBeVisible();
  await expect(original).toHaveCount(0);
  await expect.poll(() => cropped.evaluate((canvas: HTMLCanvasElement) => canvas.width)).toBeLessThan(originalWidth);
  await dlg.getByRole("button", { name: "원본으로 돌아가기", exact: true }).click();
  await expect(original).toBeVisible();
  await expect(outline).toHaveAttribute("points", selected!);

  // [다음 장 추가] from the album: a file chooser opens and the second page joins the same receipt.
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dlg.getByRole("button", { name: "다음 장 추가" }).click()]);
  await chooser.setFiles(await receiptJpeg("s8-page2"));
  await finishScan(page);
  await expect(dlg).toHaveCount(0);
  await expect(card.locator(".file-thumb")).toHaveCount(2);
  await expect(card.getByText("올리는 중…")).toHaveCount(0, { timeout: 30_000 });
  await expect(card.locator(".file-thumb .error")).toHaveCount(0);

  // The card now holds a receipt: no more scan/pick tiles; another receipt goes through [+ 영수증 추가].
  await expect(card.getByRole("button", { name: "영수증 스캔" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "사진첩/파일에서 고르기" })).toHaveCount(0);
  await page.getByRole("button", { name: "+ 영수증 추가" }).click();
  await expect(receiptCard(page, 2).getByRole("button", { name: "영수증 스캔" })).toBeVisible();

  // Removing every photo of card 1 brings its tiles back (no values typed, so no confirmation).
  await card.getByRole("button", { name: "사진 삭제" }).first().click();
  await card.getByRole("button", { name: "사진 삭제" }).first().click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: "삭제", exact: true });
  if (await confirm.isVisible()) await confirm.click();
  await expect(card.getByRole("button", { name: "사진첩/파일에서 고르기" })).toBeVisible();
});
