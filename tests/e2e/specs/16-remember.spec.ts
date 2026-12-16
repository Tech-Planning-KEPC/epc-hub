// Scenario 16 (design 9.10.2, 1.26 로그인 기기 기억): the login screen's remember box and last-day picker.
//   - switch off (first deploy): the old "이 기기에 로그인 유지", no date field
//   - switch on: phones start checked, computers unchecked; default last day = today + 90 (Pacific), min/max set;
//     an out-of-range day blocks [로그인] with the error tied to the field; a remembered login registers the device
//     (D1), a new context with the same storage opens the staff screen without logging in, and [해제] of this
//     device in 내 정보 logs out with the G notice.
//   - D6 by a chair: [모든 기기 로그아웃] on the 부장 결재 위임 screen for its committee's leader (reason, re-auth at
//     prepare, expectAuthUid from getCommitteeDepartments) ends the leader's remembered device (admin_released).
import { expect, test, type Page } from "@playwright/test";
import { clearRateLimits, db, waitFor } from "../helpers/admin";
import { ACCOUNTS } from "../helpers/accounts";
import { login, newActor } from "../helpers/staff";

const leader = ACCOUNTS.leader;
const FEATURES = "settings/features";

function pacificDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

async function toPasswordStep(page: Page) {
  await page.goto("/login");
  await page.locator("#login-id").fill(leader.loginId);
  await page.getByRole("button", { name: "다음" }).click();
  await expect(page.locator("#login-pw")).toBeVisible();
}

async function setSwitch(value: "on" | "off") {
  if (value === "off") await db.doc(FEATURES).set({ rememberDevice: "off" }, { merge: true });
  else await db.doc(FEATURES).set({ rememberDevice: "on" }, { merge: true });
}

async function endLeaderDevices() {
  const snap = await db.collection(`authAccounts/${leader.uid}/devices`).get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
}

test.beforeEach(async () => clearRateLimits());
test.afterAll(async () => {
  await db.doc(FEATURES).set({ rememberDevice: "off" }, { merge: true });
  await endLeaderDevices();
});

test("switch off: the old keep-me-logged-in box, no last-day field", async ({ page }) => {
  await setSwitch("off");
  await toPasswordStep(page);
  await expect(page.getByRole("checkbox", { name: /이 기기에 로그인 유지/ })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /이 기기 기억하기/ })).toHaveCount(0);
  await expect(page.getByLabel("기억할 마지막 날")).toHaveCount(0);
});

test("switch on: remember box, last-day range, device remembered across contexts, release logs out", async ({ page, browser }, info) => {
  await setSwitch("on");
  await endLeaderDevices();
  await toPasswordStep(page);

  const box = page.getByRole("checkbox", { name: /이 기기 기억하기/ });
  await expect(box).toBeVisible();
  // 9.10.2 A: touch-first devices start checked, computers unchecked.
  if (info.project.use.hasTouch) await expect(box).toBeChecked();
  else await expect(box).not.toBeChecked();
  await expect(page.getByText("이 브라우저의 다른 탭도 이 로그인으로 바뀝니다")).toBeVisible();
  if (!(await box.isChecked())) await box.check();

  const today = pacificDate(Date.now());
  const day = page.getByLabel("기억할 마지막 날");
  await expect(day).toHaveValue(addDays(today, 90));
  await expect(day).toHaveAttribute("min", addDays(today, 1));
  await expect(day).toHaveAttribute("max", addDays(today, 365));
  await expect(page.getByText(/이 날 밤 12시\(태평양 시간\)까지/)).toBeVisible();

  // Out of range: [로그인] is blocked, the error is tied to the field and focus moves there.
  await day.fill(today);
  await page.locator("#login-pw").fill(leader.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page.getByText("내일부터 1년 안의 날짜를 고르세요")).toBeVisible();
  await expect(day).toBeFocused();
  await expect(day).toHaveAttribute("aria-invalid", "true");
  await expect(page).toHaveURL(/\/login/);

  const lastDay = addDays(today, 30);
  await day.fill(lastDay);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();

  // D1 in the background: an active device doc with the chosen last day, and the device-side record.
  const deviceId = await waitFor("remembered device", async () => {
    const snap = await db.collection(`authAccounts/${leader.uid}/devices`).get();
    const d = snap.docs.find((x) => !x.get("endedAt") && x.get("lastDay") === lastDay);
    return d?.id ?? null;
  });
  await expect.poll(() => page.evaluate((id) => JSON.parse(localStorage.getItem("epcRememberDevices") ?? "{}")[id]?.state, deviceId)).toBe("active");
  const rec = await page.evaluate(() => JSON.parse(localStorage.getItem("epcStaffAuth") ?? "null"));
  expect(rec).toMatchObject({ uid: leader.uid, persistence: "local", kind: "login" });

  // A new context with the same stored state opens the staff screen without logging in.
  const state = await page.context().storageState();
  const u = info.project.use;
  const ctx2 = await browser.newContext({ storageState: state, baseURL: u.baseURL, viewport: u.viewport, userAgent: u.userAgent, isMobile: u.isMobile, hasTouch: u.hasTouch, locale: u.locale, timezoneId: u.timezoneId });
  const page2 = await ctx2.newPage();
  await page2.goto("/login");
  await expect(page2.getByRole("heading", { name: "결재 대기" })).toBeVisible();
  await ctx2.close();

  // 내 정보 → 기억된 기기: this device is listed; [해제] logs out with the G notice.
  await page.goto("/me");
  const card = page.locator(".remember-card");
  await expect(card.getByRole("heading", { name: "기억된 기기" })).toBeVisible();
  await expect(card.getByText("이 기기")).toBeVisible();
  await card.getByRole("button", { name: /해제/ }).first().click();
  await expect(page.getByText("이 기기의 기억을 해제해 로그아웃했습니다.")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  await waitFor("device ended", async () => (await db.doc(`authAccounts/${leader.uid}/devices/${deviceId}`).get()).get("endedAt"));
  await expect.poll(() => page.evaluate(() => localStorage.getItem("epcRememberDevices"))).toBeNull();
});

test("D6 by a chair: [모든 기기 로그아웃] on 부장 결재 위임 ends the leader's devices", async ({ page, browser }, info) => {
  await setSwitch("on");
  await endLeaderDevices();
  // The leader logs in with "이 기기 기억하기" (D1 registers this device).
  await toPasswordStep(page);
  const box = page.getByRole("checkbox", { name: /이 기기 기억하기/ });
  if (!(await box.isChecked())) await box.check();
  await page.locator("#login-pw").fill(leader.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(page.getByRole("heading", { name: "결재 대기" })).toBeVisible();
  const deviceId = await waitFor("remembered device", async () => {
    const snap = await db.collection(`authAccounts/${leader.uid}/devices`).get();
    return snap.docs.find((x) => !x.get("endedAt"))?.id ?? null;
  });

  const chair = await newActor(browser, info);
  await login(chair, ACCOUNTS.chair);
  await chair.goto("/app/committee");
  await expect(chair.getByRole("heading", { name: "부장 결재 위임", level: 1 })).toBeVisible();
  const card = chair.getByRole("article", { name: `${leader.scopeCode} ` });
  await card.getByRole("button", { name: /모든 기기 로그아웃/ }).click();
  const dlg = chair.getByRole("dialog");
  await expect(dlg.getByText("비밀번호는 바뀌지 않습니다", { exact: false })).toBeVisible();
  const go = dlg.getByRole("button", { name: "로그아웃", exact: true });
  await dlg.getByLabel(/사유/).fill("휴대폰 분실");
  await go.click();
  // The chair just logged in, so prepare's 5-minute re-auth check passes without the password dialog.
  await expect(dlg.getByText("이 계정의 모든 기기를 로그아웃했습니다.")).toBeVisible();
  await waitFor("device ended", async () => (await db.doc(`authAccounts/${leader.uid}/devices/${deviceId}`).get()).get("endReason") === "admin_released");
  const req = (await db.collection(`authAccounts/${leader.uid}/endRequests`).where("byAccountId", "==", ACCOUNTS.chair.accountId).get()).docs;
  expect(req.some((d) => d.get("state") === "done" && d.get("reason") === "휴대폰 분실")).toBe(true);
  await chair.context().close();
  // The leader's open screen leaves (E): the next server check refuses the ended session.
  await page.reload();
  await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
});
