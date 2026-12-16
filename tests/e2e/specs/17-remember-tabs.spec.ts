// Scenario 17 (design 9.10.2 E/H, 1.26): several tabs of ONE browser (two pages in one context share localStorage
// and the Web Locks of the origin). The login is device-stored (legacy "이 기기에 로그인 유지", checked by default),
// so every tab shows the same staff login.
//   (a) a re-auth in tab A, then a server-side end of the session: tab B (which never re-authenticated itself)
//       logs out once, with the G notice, without looping on the refusal.
//   (b) a logout pending (D4 could not get the lock in 3 s) is finished by the remaining tab after the pressing tab
//       closed.
//   (c) a new login in another tab while a logout pending waits is not signed out by that pending.
// "Another tab is logging in" is held by taking the 'epc-staff-auth' Web Lock in a page; the re-auth is real (the
// password dialog), only the first answer of the sensitive call is replaced by reauth_required to open it.
import { createRequire } from "node:module";
import { expect, test, type Page, type Route } from "@playwright/test";
import { clearRateLimits, db } from "../helpers/admin";
import { ACCOUNTS } from "../helpers/accounts";
import { login } from "../helpers/staff";

const { FieldValue } = createRequire(import.meta.url)("firebase-admin/firestore") as typeof import("firebase-admin/firestore");
const leader = ACCOUNTS.leader;
const QUEUE = { name: "결재 대기" } as const;

const authRecord = (p: Page) => p.evaluate(() => JSON.parse(localStorage.getItem("epcStaffAuth") ?? "null"));
const pending = (p: Page) => p.evaluate(() => localStorage.getItem("epcLogoutPending"));

/** Hold the shared auth lock in this page (another tab "logging in"); returns the release. */
async function holdAuthLock(p: Page): Promise<() => Promise<void>> {
  await p.evaluate(() => new Promise<void>((held) => {
    void navigator.locks.request("epc-staff-auth", () => new Promise<void>((release) => {
      (window as unknown as { __releaseAuthLock: () => void }).__releaseAuthLock = release;
      held();
    }));
  }));
  return () => p.evaluate(() => (window as unknown as { __releaseAuthLock: () => void }).__releaseAuthLock());
}

const waitingForAuthLock = (p: Page) =>
  p.evaluate(async () => ((await navigator.locks.query()).pending ?? []).filter((l) => l.name === "epc-staff-auth").length);

async function pressLogout(p: Page) {
  await p.getByRole("button", { name: `${leader.holderName} 메뉴` }).click();
  await p.getByRole("menuitem", { name: "로그아웃" }).click();
}

test.beforeEach(async () => {
  await clearRateLimits();
  await db.doc("settings/features").set({ rememberDevice: "off" }, { merge: true });
  // A login inside the 2 s margin of an earlier end-all boundary (e.g. spec 16's D6) is refused: wait past it.
  const ended = (await db.doc(`authAccounts/${leader.uid}`).get()).get("sessionsEndedAt") as { toMillis(): number } | undefined;
  const wait = ended ? ended.toMillis() + 3500 - Date.now() : 0;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
});
test.afterAll(async () => {
  await db.doc(`authAccounts/${leader.uid}`).update({ sessionsEndedAt: FieldValue.delete() });
});

test("(a) re-auth in tab A, then a server-side end: tab B logs out once with the notice", async ({ page }) => {
  const a = page;
  await login(a, leader);
  const b = await a.context().newPage();
  await b.goto("/login");
  await expect(b.getByRole("heading", QUEUE)).toBeVisible();
  const before = await authRecord(a);
  await expect.poll(() => b.evaluate(() => sessionStorage.getItem("epcMySeq"))).toBe(String(before.seq));

  // A real re-auth in tab A: the first startLoginAliasChange answer is reauth_required (opens the password dialog),
  // the retry after the re-auth is answered locally (no code mail).
  await a.waitForTimeout(1200); // a later auth_time second than the login
  let calls = 0;
  await a.route("**/startLoginAliasChange", async (route: Route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.continue();
    const headers = { "access-control-allow-origin": req.headers().origin ?? "*", "content-type": "application/json" };
    calls++;
    if (calls === 1) {
      return route.fulfill({ status: 401, headers, body: JSON.stringify({ error: { status: "UNAUTHENTICATED", message: "reauth_required", details: { reason: "reauth_required" } } }) });
    }
    return route.fulfill({ status: 200, headers, body: JSON.stringify({ result: { requestId: "e2e-req", email: "alias@e2e.example.com", minutes: 10 } }) });
  });
  await a.goto("/me");
  const alias = a.locator(".card", { has: a.getByRole("heading", { name: "로그인용 개인 이메일" }) });
  await alias.getByRole("button", { name: /등록하기|바꾸기/ }).click();
  await alias.locator("input").first().fill("alias@e2e.example.com");
  await alias.getByRole("button", { name: "코드 받기" }).click();
  const dlg = a.getByRole("dialog", { name: "비밀번호 다시 입력" });
  await dlg.locator("#reauth-pw").fill(leader.password);
  await dlg.getByRole("button", { name: "확인" }).click();
  // (the new User object reloads the account, so the card itself may start over; the record is the evidence)
  await expect.poll(() => authRecord(a).then((r) => r?.kind), { timeout: 20_000 }).toBe("reauth");
  const after = await authRecord(a);
  expect(after).toMatchObject({ uid: leader.uid, kind: "reauth", seq: before.seq + 1, loginSeq: before.loginSeq });
  expect(after.authTime).toBeGreaterThan(before.authTime);

  // Tab B follows the same lineage to the new seq (E 맞추기 3), then tab A goes away.
  await expect.poll(() => b.evaluate(() => sessionStorage.getItem("epcMySeq"))).toBe(String(after.seq));
  await a.close();

  // Server-side end of every session of the login (boundary + the users/{id} signal).
  let accountCalls = 0;
  b.on("request", (r) => {
    if (r.url().includes("/getMyAccount") && r.method() === "POST") accountCalls++;
  });
  await db.doc(`authAccounts/${leader.uid}`).update({ sessionsEndedAt: new Date() });
  await db.doc(`users/${leader.accountId}`).update({ sessionsChangedAt: new Date() });

  await expect(b).toHaveURL(/\/login/, { timeout: 30_000 });
  await expect(b.getByText("로그인이 끝났습니다. 다시 로그인해 주세요.")).toBeVisible();
  await expect.poll(() => authRecord(b)).toMatchObject({ uid: null, kind: "logout" });
  // Once: no refusal -> reload -> refusal loop keeps asking the server.
  const settled = accountCalls;
  await b.waitForTimeout(4000);
  expect(accountCalls - settled).toBe(0);
  expect(accountCalls).toBeLessThanOrEqual(3);
  await b.close();
  await db.doc(`authAccounts/${leader.uid}`).update({ sessionsEndedAt: FieldValue.delete() });
});

test("(b) a logout pending is finished by the remaining tab after the pressing tab closed", async ({ page }) => {
  const a = page;
  await login(a, leader);
  const b = await a.context().newPage();
  await b.goto("/login");
  await expect(b.getByRole("heading", QUEUE)).toBeVisible();

  // Tab A "is logging in" (holds the lock): [로그아웃] in tab B cannot get it within 3 s -> logout pending, no signOut.
  const release = await holdAuthLock(a);
  await pressLogout(b);
  await expect(b).toHaveURL(/\/login/, { timeout: 15_000 });
  await expect(b.getByText("이전 로그아웃을 마무리하는 중입니다")).toBeVisible();
  const p = JSON.parse((await pending(b))!);
  expect(p).toMatchObject({ uid: leader.uid, persistence: "local" });
  expect((await authRecord(b)).uid).toBe(leader.uid); // nothing signed out yet

  // The pressing tab closes; tab A finishes the pending once it gets the lock (no reload).
  await b.close();
  await release();
  await expect(a).toHaveURL(/\/login/, { timeout: 20_000 });
  await expect.poll(() => pending(a)).toBeNull();
  await expect.poll(() => authRecord(a)).toMatchObject({ uid: null, kind: "logout" });
});

test("(c) a new login in another tab is not signed out by the first tab's logout", async ({ page }) => {
  const a = page;
  // Tab B is on the password step before anyone is logged in (the form stays while A logs in).
  const b = await a.context().newPage();
  await b.goto("/login");
  await b.locator("#login-id").fill(leader.loginId);
  await b.getByRole("button", { name: "다음" }).click();
  await b.locator("#login-pw").fill(leader.password);

  await login(a, leader);
  const first = await authRecord(a);
  await a.waitForTimeout(1200); // B's login gets a later auth_time second

  // B's login is moving in (its commit waits for the lock); meanwhile A presses [로그아웃] -> logout pending.
  const release = await holdAuthLock(b);
  await b.getByRole("button", { name: "로그인", exact: true }).click();
  await expect.poll(() => waitingForAuthLock(b), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  await pressLogout(a);
  await expect.poll(() => pending(a), { timeout: 15_000 }).not.toBeNull();
  expect(JSON.parse((await pending(a))!).seqAtPress).toBe(first.seq);

  // B's commit runs first (lock order); the pending then sees a real new login and does not sign it out.
  await release();
  await expect(b.getByRole("heading", QUEUE)).toBeVisible({ timeout: 20_000 });
  await expect(a.getByText("다른 탭에서 새로 로그인해 이 탭의 로그아웃은 하지 않았습니다.")).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => pending(a)).toBeNull();
  const now = await authRecord(b);
  expect(now).toMatchObject({ uid: leader.uid, kind: "login" });
  expect(now.loginSeq).toBeGreaterThan(first.seq);
  // still logged in a while later, in both tabs
  await b.waitForTimeout(3000);
  await expect(b.getByRole("heading", QUEUE)).toBeVisible();
  expect((await authRecord(b)).uid).toBe(leader.uid);
  await b.close();
});
