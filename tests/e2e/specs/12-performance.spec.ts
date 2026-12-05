// Q69 performance regressions. Interception delays test traffic in the emulator without a real OCR request.
import { expect, test } from "@playwright/test";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { clearRateLimits } from "../helpers/admin";
import { attachFile, chooseDepartment, fillClaimant, finishScan, pastDate, receiptCard, startClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { login } from "../helpers/staff";

test.beforeEach(async () => clearRateLimits());

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test("initial staff login reads the account once", async ({ page }) => {
  let accountReads = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/getMyAccount")) accountReads++;
  });
  await login(page, ACCOUNTS.leader);
  await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();
  expect(accountReads).toBe(1);
});

test("local thumbnail precedes slot response and a lost reply retries the same allocation", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const releaseResponse = deferred();
  const received = deferred();
  const requests: string[] = [];
  await page.route("**/createUploadSlot", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    requests.push(request.postDataJSON().data.requestId);
    if (requests.length !== 1) return route.continue();

    const response = await route.fetch();
    received.release();
    await releaseResponse.promise;
    if (response.ok()) await route.abort("failed");
    else await route.fulfill({ response });
  });

  await startClaim(page, uniqueEmail("slot-reply"));
  await chooseDepartment(page, COMMITTEE.code, COMMITTEE.deptCode);
  const card = receiptCard(page, 1);
  try {
    await card.locator('input[type="file"][multiple]').setInputFiles(await receiptJpeg("slow-slot"));
    await finishScan(page);
    await received.promise;
    await expect(card.locator('.file-thumb[data-upload-status="uploading"] canvas')).toBeVisible();
    await expect.poll(() => card.locator(".file-thumb canvas").evaluate((el) => {
      const canvas = el as HTMLCanvasElement;
      return canvas.getContext("2d")?.getImageData(0, 0, 1, 1).data[3] ?? 0;
    })).toBe(255);
    const bar = page.locator(".claim-total-bar");
    await expect(bar.getByRole("button", { name: "확인 화면으로" })).toBeDisabled();
    await expect(bar.getByRole("status")).toHaveText("첨부 처리 중…");
    const fits = await bar.evaluate((el) => {
      const button = el.querySelector("button")!.getBoundingClientRect();
      const [count, amount] = [...el.querySelectorAll(".claim-total > *")].map((item) => item.getBoundingClientRect());
      return count.right < amount.left && amount.right < button.left && count.bottom > amount.top;
    });
    expect(fits).toBe(true);
    await expect(card.getByPlaceholder("예: Costco")).toBeEnabled();
  } finally {
    releaseResponse.release();
  }
  await expect(card.locator('.file-thumb[data-upload-status="done"]')).toHaveCount(1);
  await expect(page.locator(".claim-total-bar").getByRole("button", { name: "확인 화면으로" })).toBeEnabled();
  expect(requests).toHaveLength(2);
  expect(!!requests[0] && requests[0] === requests[1]).toBe(true);
});

test("a late OCR result preserves typed values and the review snapshot", async ({ page }) => {
  const releaseOcr = deferred();
  const started = deferred();
  await page.route("**/createDraft", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, result: { ...body.result, ocrAvailable: true } } });
  });
  await page.route("**/suggestReceiptFields", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const data = request.postDataJSON().data;
    const headers = { "access-control-allow-origin": request.headers().origin ?? "*" };
    if (data.mode === "warm") return route.fulfill({ json: { result: { warm: true } }, headers });
    started.release();
    await releaseOcr.promise;
    await route.fulfill({
      headers,
      json: { result: {
        requestId: data.requestId, runRef: null, runId: null, status: "ok", canRetry: false, retryAfter: null,
        totalCents: 999, receiptDate: pastDate(7), merchant: "AUTO MERCHANT",
      } },
    });
  });

  await startClaim(page, uniqueEmail("ocr-late"));
  await chooseDepartment(page, COMMITTEE.code, COMMITTEE.deptCode);
  const card = receiptCard(page, 1);
  try {
    await attachFile(card, await receiptJpeg("late-ocr"));
    await started.promise;
    const merchant = card.getByPlaceholder("예: Costco");
    await expect(merchant).toBeEnabled();
    await merchant.fill("Typed merchant");
    await card.locator('input[type="date"]').fill(pastDate(3));
    await card.getByPlaceholder("0.00").first().fill("32.54");
    await card.locator(".alloc select").first().selectOption(COMMITTEE.itemCode);
    await card.getByPlaceholder("예: VIP 집회 다과").first().fill("Performance fixture");
    await fillClaimant(page, { nameKo: "시험청구", nameEn: "TEST CLAIM", phone: "213-555-0101" });
    await page.getByRole("button", { name: "확인 화면으로" }).click();
    await expect(page.getByRole("heading", { name: "제출 전 확인" })).toBeVisible();
    const delivered = page.waitForResponse((response) => {
      if (!response.url().endsWith("/suggestReceiptFields")) return false;
      return response.request().method() === "POST" && response.request().postDataJSON().data.mode === "start";
    });
    releaseOcr.release();
    await (await delivered).finished();
    await expect(page.locator(".review-merchant")).toHaveText("Typed merchant");
    await expect(page.locator(".review-amount")).toHaveText("$32.54");
    await page.getByRole("button", { name: "고치기", exact: true }).click();
    await expect(merchant).toHaveValue("Typed merchant");
    await expect(card.getByPlaceholder("0.00").first()).toHaveValue("32.54");
  } finally {
    releaseOcr.release();
  }
});

test("returning to the receipt form retrieves the pending OCR result without starting another read", async ({ page }) => {
  await page.route("**/createDraft", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, result: { ...body.result, ocrAvailable: true } } });
  });
  const release = deferred();
  const started = deferred();
  let startCalls = 0;
  let statusCalls = 0;
  const date = pastDate(4);
  await page.route("**/suggestReceiptFields", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const request = route.request().postDataJSON().data;
    if (request.mode === "warm") return route.fulfill({ json: { result: { warm: true } } });
    const run = { requestId: request.requestId, runRef: "fixture", runId: "fixture", canRetry: false, retryAfter: null };
    if (request.mode === "start") {
      startCalls++;
      started.release();
      await release.promise;
      return route.fulfill({ json: { result: { ...run, status: "pending", totalCents: null, receiptDate: null, merchant: null } } });
    }
    statusCalls++;
    return route.fulfill({ json: { result: { ...run, status: "ok", totalCents: 1648, receiptDate: date, merchant: "RETURNED RECEIPT" } } });
  });

  await startClaim(page, uniqueEmail("ocr-return"));
  const card = receiptCard(page, 1);
  try {
    await attachFile(card, await receiptJpeg("ocr-return"));
    await started.promise;
    await page.clock.install();
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const response = page.waitForResponse(r => r.url().endsWith("/suggestReceiptFields") &&
      r.request().method() === "POST" && r.request().postDataJSON().data.mode === "start");
    release.release();
    await (await response).finished();
    await page.clock.fastForward(46_000);
    await expect(card.getByPlaceholder("예: Costco")).toHaveValue("");
    expect(statusCalls).toBe(0);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(card.getByPlaceholder("예: Costco")).toHaveValue("RETURNED RECEIPT");
    await expect(card.getByPlaceholder("0.00").first()).toHaveValue("16.48");
    await expect(card.locator('input[type="date"]')).toHaveValue(date);
    expect(startCalls).toBe(1);
    expect(statusCalls).toBe(1);
  } finally {
    release.release();
  }
});
