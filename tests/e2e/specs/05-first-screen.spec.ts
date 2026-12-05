// Scenario 5: the claim screen's first step (design.md 8.1 첫 화면 표시, 14 "첫 화면"). The email field shows at
// once; only [확인 코드 받기] waits for the anonymous session + draft ("준비 중…"); the public-device switch is
// optional and never changes the step; a failed preparation offers [다시 시도], which keeps the typed email and
// ends with ONE draft (same prepare-request id). createDraft is held / failed with Playwright route interception.
import { expect, test, type Page, type Route } from "@playwright/test";
import { clearRateLimits, db } from "../helpers/admin";
import { claimantEmailCode } from "../helpers/mail";
import { pastDate, randomAmount, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { COMMITTEE } from "../helpers/accounts";
import { receiptJpeg } from "../helpers/images";

test.beforeEach(async () => clearRateLimits());

const CREATE_DRAFT = "**/createDraft";
const emailBox = (page: Page) => page.locator(".card", { has: page.getByRole("heading", { name: "이메일 확인" }) });
const sendButton = (page: Page) => emailBox(page).getByRole("button", { name: /준비 중…|확인 코드 받기|코드 다시 받기/ });
const publicSwitch = (page: Page) => page.getByRole("checkbox", { name: /공용 기기/ });

test("returning claimants see the previous department and name before the form becomes editable", async ({ page }) => {
  const email = uniqueEmail("prefill-ready");
  await submitNewClaim(page, {
    email, committee: COMMITTEE.code, dept: COMMITTEE.deptCode,
    receipts: [{ file: await receiptJpeg("prefill-ready"), date: pastDate(5), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "이전 청구" }],
    claimant: { nameKo: "미리채움 시험", nameEn: "PREFILL FIXTURE", phone: "213-555-0164" },
  });

  let release!: () => void;
  const prefillGate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/getClaimantPrefill", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await prefillGate;
    await route.continue();
  });
  await page.goto("/claim/new");
  await page.locator("#cl-email").fill(email);
  const requested = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/getClaimantPrefill"));
  const eligible = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/checkClaimantEligibility"));
  try {
    await sendButton(page).click();
    await Promise.all([requested, eligible]);
    const loading = page.getByRole("status");
    await expect(loading).toHaveText("기본 정보 조회 중.");
    await expect(loading.locator(".ui-spinner")).toHaveCSS("animation-name", "ui-spin");
    await expect(page.locator("#cl-committee")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator("#cl-committee")).toHaveValue(COMMITTEE.code);
  await expect(page.locator("#cl-dept")).toHaveValue(COMMITTEE.deptCode);
  await expect(page.locator("#cl-nameko")).toHaveValue("미리채움 시험");
  const clear = page.getByRole("button", { name: "기본 정보 지우기", exact: true });
  await expect(clear).toBeVisible();
  await expect(page.getByText("지난 청구 정보로 채웠어요")).toHaveCount(0);
  await expect(page.locator("#cl-code")).toHaveCount(0);

  await page.locator("#cl-nameko").fill("직접 수정한 이름");
  await clear.click();
  await expect(page.locator("#cl-committee")).toHaveValue("");
  await expect(page.locator("#cl-nameko")).toHaveValue("직접 수정한 이름");
  await expect(clear).toHaveCount(0);
});

/** Finish the email step WITHOUT touching the public-device switch, and land on the form. */
async function verifyAndReachForm(page: Page, email: string) {
  const box = emailBox(page);
  await expect(sendButton(page)).toHaveText("확인 코드 받기");
  await expect(sendButton(page)).toBeEnabled();
  const since = Date.now();
  await sendButton(page).click();
  await expect(box.getByText("6자리 코드를 보냈어요")).toBeVisible();
  await page.locator("#cl-code").fill(await claimantEmailCode(email, since));
  await box.getByRole("button", { name: "확인", exact: true }).click();
  await expect(page.locator("#cl-committee")).toBeVisible();
}

/** The draft id answered by createDraft (callable response body { result: { draftId } }). */
async function draftIdOf(res: { json: () => Promise<any> }) {
  return (await res.json()).result.draftId as string;
}

async function draftsOfOwner(draftId: string) {
  const d = await db.doc(`drafts/${draftId}`).get();
  expect(d.exists).toBe(true);
  const q = await db.collection("drafts").where("uid", "==", d.get("uid")).get();
  return q.docs;
}

test("email field at once; send waits for the draft; public-device switch never changes the step", async ({ page }, info) => {
  const email = uniqueEmail(`s5a-${info.project.name}`);
  // Hold createDraft until the screen has been checked in its "not ready" state (past 5 s and 20 s).
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let calls = 0;
  await page.route(CREATE_DRAFT, async (route: Route) => {
    calls++;
    await released;
    await route.continue();
  });

  await page.goto("/claim/new");
  // The email field is usable before the draft exists; send shows 준비 중… and is disabled.
  const input = page.locator("#cl-email");
  await expect(input).toBeVisible();
  await expect(input).toBeEditable();
  await input.fill(email);
  await expect(sendButton(page)).toHaveText("준비 중…");
  await expect(sendButton(page)).toBeDisabled();
  await expect(emailBox(page).getByRole("status")).toContainText("작성 준비 중입니다…");

  // The switch is optional: on and off, the email step and the typed address stay.
  await publicSwitch(page).check();
  await expect(emailBox(page)).toBeVisible();
  await expect(input).toHaveValue(email);
  await publicSwitch(page).uncheck();
  await expect(emailBox(page)).toBeVisible();
  await expect(input).toHaveValue(email);

  // 5 s: slow; 20 s: stalled with [다시 시도], which waits for the request already sent (no second createDraft).
  await expect(emailBox(page).getByText("준비에 시간이 걸리고 있습니다. 잠시만 기다려 주세요.")).toBeVisible({ timeout: 10_000 });
  await expect(emailBox(page).getByText("준비가 아직 끝나지 않았습니다. [다시 시도]를 눌러 주세요.")).toBeVisible({ timeout: 25_000 });
  await emailBox(page).getByRole("button", { name: "다시 시도" }).click();
  await expect(emailBox(page).getByRole("status")).toContainText("작성 준비 중입니다…");
  expect(calls).toBe(1);
  await expect(sendButton(page)).toBeDisabled();

  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/createDraft")), Promise.resolve(release())]);
  const draftId = await draftIdOf(res);
  await expect(sendButton(page)).toHaveText("확인 코드 받기");
  await expect(input).toHaveValue(email);
  await expect(emailBox(page).getByRole("button", { name: "다시 시도" })).toHaveCount(0);
  expect(calls).toBe(1);

  // Toggling after ready does not change the step either; then verify without the switch.
  await publicSwitch(page).check();
  await publicSwitch(page).uncheck();
  await expect(emailBox(page)).toBeVisible();
  await expect(publicSwitch(page)).not.toBeChecked();
  await verifyAndReachForm(page, email);
  expect((await draftsOfOwner(draftId)).length).toBe(1);
});

test("failed preparation: [다시 시도] keeps the typed email and ends with one draft", async ({ page }, info) => {
  const email = uniqueEmail(`s5b-${info.project.name}`);
  // The codes list is slow the whole time: it must not hold up the email step (8.1).
  let releaseCodes!: () => void;
  const codesReleased = new Promise<void>((r) => (releaseCodes = r));
  await page.route("**/getPublicCodes", async (route: Route) => {
    await codesReleased;
    await route.continue();
  });
  // First createDraft reaches the server (the draft IS created) but the answer is lost; later calls pass.
  let calls = 0;
  await page.route(CREATE_DRAFT, async (route: Route) => {
    calls++;
    if (calls === 1) {
      await route.fetch();
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await page.goto("/claim/new");
  await page.locator("#cl-email").fill(email);
  const status = emailBox(page).getByRole("status");
  await expect(status).toContainText("준비하지 못했습니다. [다시 시도]를 눌러 주세요.");
  await expect(sendButton(page)).toHaveText("준비 중…");
  await expect(sendButton(page)).toBeDisabled();
  await expect(page.locator("#cl-email")).toHaveValue(email);

  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/createDraft") && r.ok()),
    emailBox(page).getByRole("button", { name: "다시 시도" }).click(),
  ]);
  const draftId = await draftIdOf(res);
  expect(calls).toBe(2);
  await expect(page.locator("#cl-email")).toHaveValue(email);
  // Same prepare-request id: the server handed back the draft the lost call made, not a second one.
  expect((await res.json()).result.reused).toBe(true);
  expect((await draftsOfOwner(draftId)).length).toBe(1);

  await verifyAndReachForm(page, email);
  // Only the classification step waits for the codes list.
  await expect(page.getByText("분류 목록을 불러오는 중입니다…")).toBeVisible();
  releaseCodes();
  await expect(page.getByText("분류 목록을 불러오는 중입니다…")).toHaveCount(0);
  await page.locator("#cl-committee").selectOption("2");
});
