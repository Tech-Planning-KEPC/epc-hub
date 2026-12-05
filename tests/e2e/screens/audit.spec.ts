// Layout audit (design 8.3.6 점검 도구, 30th review F4·F6). Opens every promised screen and state for one
// project (engine × width), measures each layout and text rule (audit-lib.ts), writes <AUDIT>/report-<project>.json and a
// screenshot per screen, then FAILS if any violation was found or any promised screen was not reached.
// Run: scripts/e2e-audit.sh   (or, with emulators running: npm run audit -w tests/e2e)
// AUDIT_LANG=en scripts/e2e-audit.sh: the claimant screens in English (design 8.3.7; the choice is put in localStorage
// before the first claimant page loads). Staff screens use their own contexts and stay Korean.
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { adminRequest, clearRateLimits, db, fnLib, seedStaffAccount } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE, loginIdOf, type E2EAccount } from "../helpers/accounts";
import { attachFile, chooseDepartment, fillClaimant, pastDate, randomLetters, receiptCard, UI_TEXT, uniqueEmail, verifyEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { login, newActor, submitLogin } from "../helpers/staff";
import { ADMIN_EXCLUDED, AUDIT_LANG, AUDIT_PROJECTS, focusChecks, LONG, measure, OUT, readSeed, settle, shotsDir, type AuditMeta, type Seed, type Violation } from "./audit-lib";

/** Claimant screen texts in the audited language. */
const T = UI_TEXT[AUDIT_LANG];
const lang = AUDIT_LANG;

/** Controls whose focus must not be hidden by a fixed/sticky bar (rule ⑤). */
const FOCUS_SEL = 'main input[type="date"], main select';

interface Ctx {
  page: Page;
  seed: Seed;
  meta: AuditMeta;
  actor: (a: E2EAccount) => Promise<Page>;
  /** A new logged-out browser page (own context, closed at the end). */
  fresh: () => Promise<Page>;
  claimActionPage: () => Promise<Page>;
}
interface Screen {
  id: string;
  /** Only promised on phone widths (< 640px), e.g. the bottom tab menus. */
  phoneOnly?: boolean;
  run: (c: Ctx, check: Check) => Promise<void>;
}
type Check = (page: Page, o?: { scope?: string; focus?: string; full?: boolean }) => Promise<void>;

const heading = (p: Page, name: string | RegExp) => expect(p.getByRole("heading", { name, level: 1 }).first()).toBeVisible();
const go = async (p: Page, url: string, h: string | RegExp, data?: (p: Page) => Promise<void>) => {
  await p.goto(url);
  await heading(p, h);
  if (data) await data(p);
};
const sees = (text: string) => async (p: Page) => expect(p.getByText(text, { exact: false }).locator("visible=true").first()).toBeVisible();

/** Open a menu (name menu / tab menu), audit the open list, close it. */
async function withMenu(p: Page, trigger: string, check: Check) {
  const btn = p.getByRole("button", { name: trigger, exact: true }).locator("visible=true").first();
  await btn.click();
  await expect(p.getByRole("menu", { name: trigger })).toBeVisible();
  await check(p, { scope: `[role="menu"]`, full: false });
  await p.keyboard.press("Escape");
}

/** Claimant: new claim filled with one photo receipt and long texts (not submitted). */
async function fillNewClaim(p: Page) {
  await clearRateLimits();
  await verifyEmail(p, uniqueEmail("audit-form"), { lang });
  await chooseDepartment(p, COMMITTEE.code, COMMITTEE.deptCode);
  const card = receiptCard(p, 1, lang);
  await attachFile(card, await receiptJpeg("audit-form"), 1, lang);
  await card.locator('input[type="date"]').fill(pastDate(2));
  await card.getByPlaceholder(T.merchantPh).fill(LONG.merchant(randomLetters(5)));
  await card.getByPlaceholder("0.00").first().fill("123.45");
  await card.locator(".alloc select").first().selectOption(COMMITTEE.itemCode);
  await card.getByPlaceholder(T.descPh).first().fill(LONG.description);
  await fillClaimant(p, { nameKo: LONG.nameKo, nameEn: LONG.nameEn, phone: "213-555-0199" });
  await p.locator("body").click({ position: { x: 1, y: 1 } });
}

const SCREENS: Screen[] = [
  // ---- no login: claimant and account screens
  { id: "home", run: async ({ page }, check) => { await page.goto("/"); await expect(page.getByRole("link", { name: T.newClaim })).toBeVisible(); await check(page); } },
  {
    id: "problem-report-email",
    run: async ({ page }, check) => {
      const title = lang === "en" ? "Report a problem" : "문제 신고";
      await page.goto("/");
      await page.getByRole("link", { name: title }).click();
      await heading(page, title);
      await expect(page.getByRole("heading", { name: T.verifyTitle })).toBeVisible();
      await check(page);
    },
  },
  {
    id: "problem-report-form",
    run: async ({ page }, check) => {
      await page.goto("/report");
      await clearRateLimits();
      await verifyEmail(page, uniqueEmail("audit-report"), { lang });
      const body = page.getByRole("textbox", { name: lang === "en" ? "What went wrong?" : "무엇이 문제였나요?" });
      await expect(body).toBeVisible();
      await body.fill(lang === "en" ? "The previous screen did not finish loading." : "이전 화면을 계속 불러오는 중입니다.");
      await check(page);
    },
  },
  { id: "claim-new-email", run: async ({ page }, check) => { await page.goto("/claim/new"); await expect(page.getByRole("heading", { name: T.verifyTitle })).toBeVisible(); await check(page); } },
  {
    id: "claim-new-form",
    run: async ({ page }, check) => {
      await page.goto("/claim/new");
      await fillNewClaim(page);
      await check(page, { focus: 'input[type="date"], select' });
    },
  },
  {
    id: "claim-new-review",
    run: async ({ page }, check) => {
      // Continues from claim-new-form (same page).
      await page.getByRole("button", { name: T.toReview }).click();
      await expect(page.getByRole("button", { name: T.submit, exact: true })).toBeVisible();
      await check(page);
    },
  },
  { id: "claim-view-empty", run: async ({ page }, check) => { await go(page, "/claim/view", T.myClaims); await check(page); } },
  {
    id: "claim-view-filled",
    run: async ({ page, seed }, check) => {
      await go(page, seed.long.viewUrl, T.myClaims);
      await clearRateLimits();
      await verifyEmail(page, seed.long.email, { lang });
      await sees(seed.long.no)(page);
      await check(page);
    },
  },
  {
    id: "claim-view-pending",
    run: async ({ claimActionPage, seed }, check) => {
      const page = await claimActionPage();
      await go(page, seed.dept.viewUrl, T.myClaims);
      await expect(page.getByRole("link", { name: lang === "en" ? "Edit" : "수정", exact: true })).toBeVisible();
      await check(page);
    },
  },
  {
    id: "claim-cancel-reasons",
    run: async ({ claimActionPage, seed }, check) => {
      const page = await claimActionPage();
      await page.getByRole("link", { name: lang === "en" ? "Cancel claim" : "청구 취소", exact: true }).click();
      await clearRateLimits();
      await verifyEmail(page, seed.dept.email, { fixed: true, lang });
      const reasons = page.locator(".cancel-reasons");
      await expect(reasons.getByRole("radio")).toHaveCount(4);
      await check(page);
    },
  },
  {
    id: "claim-cancel-confirm",
    run: async ({ claimActionPage }, check) => {
      const page = await claimActionPage();
      await page.getByRole("radio", { name: lang === "en" ? "Other" : "기타", exact: true }).check();
      await page.getByPlaceholder(lang === "en" ? "Enter a reason" : "이유를 적어 주세요").fill(LONG.description);
      await page.getByRole("button", { name: lang === "en" ? "Cancel claim" : "청구 취소하기", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await check(page, { scope: '[role="dialog"]', full: false });
    },
  },
  {
    id: "claim-deposit",
    run: async ({ claimActionPage, seed }, check) => {
      const page = await claimActionPage();
      await go(page, seed.sent.depositUrl, lang === "en" ? "Check deposit" : "수표 입금 완료", sees(seed.sent.checkNumber));
      await check(page);
    },
  },
  {
    id: "claim-deposit-confirm",
    run: async ({ claimActionPage }, check) => {
      const page = await claimActionPage();
      await page.getByRole("button", { name: lang === "en" ? "Deposit done" : "입금 완료", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await check(page, { scope: '[role="dialog"]', full: false });
    },
  },
  { id: "claim-edit-verify", run: async ({ page, seed }, check) => { await go(page, seed.rejected.editUrl, T.editTitle, sees(seed.rejected.no)); await check(page); } },
  {
    id: "claim-edit-form",
    run: async ({ page, seed }, check) => {
      await clearRateLimits();
      await verifyEmail(page, seed.rejected.email, { fixed: true, lang });
      await expect(receiptCard(page, 1, lang).getByPlaceholder(T.merchantPh)).toBeVisible();
      await check(page, { focus: 'input[type="date"], select' });
    },
  },
  { id: "login", run: async ({ page }, check) => { await page.goto("/login"); await expect(page.locator("#login-id")).toBeVisible(); await check(page); } },
  {
    id: "login-password",
    run: async ({ page }, check) => {
      await page.goto("/login");
      await page.locator("#login-id").fill(ACCOUNTS.leader.loginId);
      await page.getByRole("button", { name: "다음" }).click();
      await expect(page.locator("#login-pw")).toBeVisible();
      await check(page);
    },
  },
  {
    id: "login-register",
    run: async ({ page }, check) => {
      await clearRateLimits();
      await page.goto("/login");
      await page.locator("#login-id").fill(loginIdOf(await auditUnregistered()));
      await page.getByRole("button", { name: "다음" }).click();
      await expect(page.getByRole("heading", { name: "담당자 등록 신청" })).toBeVisible();
      await page.locator("#rg-name").fill(LONG.nameKo);
      await page.locator("#rg-member").fill("1234567890");
      await page.locator("#rg-phone").fill("213-555-0199");
      await page.locator("#rg-email").fill("a-rather-long-personal-address.for-layout@e2e.example.com");
      await check(page);
    },
  },
  { id: "password-self-reset", run: async ({ page }, check) => { await go(page, "/password/self-reset", "비밀번호를 잊으셨나요?"); await check(page); } },
  {
    id: "password-must-change",
    run: async ({ fresh }, check) => {
      const p = await fresh();
      await submitLogin(p, loginIdOf(MUST_CHANGE.accountId), await auditMustChange());
      await expect(p.getByRole("heading", { name: "비밀번호 바꾸기" })).toBeVisible();
      await expect(p.locator("#mc-transfer-code")).toBeVisible();
      await check(p);
    },
  },
  { id: "password-forgot", run: async ({ page }, check) => { await go(page, "/password/forgot", "비밀번호를 잊었어요"); await check(page); } },

  // ---- leader (부장)
  { id: "leader-queue", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.leader); await go(p, "/app", "결재 대기", sees(seed.dept.no)); await check(p); } },
  { id: "leader-history", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.leader); await go(p, "/app/history", "청구 이력", sees(seed.long.no)); await check(p, { focus: FOCUS_SEL }); } },
  { id: "leader-claim", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.leader); await go(p, `/app/claims/${seed.dept.id}`, seed.dept.no); await check(p); } },
  {
    id: "leader-approve-sheet",
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.leader);
      await go(p, `/app/claims/${seed.dept.id}`, seed.dept.no);
      await p.getByRole("button", { name: "승인", exact: true }).locator("visible=true").first().click();
      const dlg = p.getByRole("dialog");
      await expect(dlg.getByRole("button", { name: "승인하기" })).toBeVisible();
      await check(p, { scope: '[role="dialog"]', full: false });
      await dlg.getByRole("button", { name: "취소" }).click();
      await expect(dlg).toHaveCount(0);
    },
  },
  { id: "leader-claim-long", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.leader); await go(p, `/app/claims/${seed.long.id}`, seed.long.no, sees(LONG.nameEn)); await check(p); } },
  { id: "leader-me", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.leader); await go(p, "/me", "내 정보"); await check(p); } },
  {
    id: "leader-name-menu",
    run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.leader); await go(p, "/app", "결재 대기"); await withMenu(p, `${ACCOUNTS.leader.holderName} 메뉴`, check); },
  },

  {
    id: "leader-signature-library",
    run: async ({ actor }, check) => {
      const p = await actor(ACCOUNTS.leader);
      await go(p, "/me", "내 정보");
      const library = p.getByRole("region", { name: "내 서명" });
      await library.getByRole("button", { name: "서명 추가" }).click();
      await library.getByRole("button", { name: "화면에 서명" }).click();
      await expect(library.getByLabel("서명 입력 영역")).toBeVisible();
      await check(p);
    },
  },
  {
    id: "leader-signature-approval",
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.leader);
      const settings = db.doc("settings/signature");
      const previous = (await settings.get()).data();
      try {
        await settings.set({ mode: "required", generation: 3001 }, { merge: true });
        await go(p, `/app/claims/${seed.dept.id}`, seed.dept.no);
        await p.locator(".wf-detail-actions").getByRole("button", { name: "승인", exact: true }).click();
        const dialog = p.getByRole("dialog");
        const direct = dialog.getByRole("radio", { name: "직접 서명", exact: true });
        const register = dialog.getByRole("link", { name: "서명 등록하기", exact: true });
        await expect(direct.or(register)).toBeVisible();
        if (await direct.isVisible()) {
          await direct.check();
          await expect(dialog.getByLabel("서명 입력 영역")).toBeVisible();
        }
        await check(p, { scope: '[role="dialog"]', full: false });
        await dialog.getByRole("button", { name: "닫기" }).click();
      } finally {
        if (previous) await settings.set(previous);
        else await settings.delete();
      }
    },
  },

  // ---- chair (위원장)
  { id: "chair-queue", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app", "결재 대기", sees(seed.chair.no)); await check(p); } },
  { id: "chair-history", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app/history", "청구 이력", sees(seed.long.no)); await check(p, { focus: FOCUS_SEL }); } },
  { id: "chair-claim", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, `/app/claims/${seed.chair.id}`, seed.chair.no); await check(p); } },
  { id: "chair-committee", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app/committee", "우리 위원회 부서", sees("2.1")); await check(p); } },
  {
    id: "chair-committee-redirect-dialog",
    run: async ({ actor }, check) => {
      const p = await actor(ACCOUNTS.chair);
      await go(p, "/app/committee", "우리 위원회 부서", sees("2.1"));
      await p.locator("tr", { hasText: `${COMMITTEE.deptCode} ` }).first().getByRole("button", { name: "리다이렉트 설정" }).click();
      const dlg = p.getByRole("dialog");
      await expect(dlg.getByRole("button", { name: "설정" })).toBeVisible();
      await check(p, { scope: '[role="dialog"]', full: false, focus: '[role="dialog"] input[type="date"], [role="dialog"] select' });
      await p.keyboard.press("Escape");
      await expect(dlg).toHaveCount(0);
    },
  },
  {
    id: "chair-committee-reset-dialog",
    run: async ({ actor }, check) => {
      const p = await actor(ACCOUNTS.chair);
      await go(p, "/app/committee", "우리 위원회 부서", sees("2.1"));
      const box = p.getByRole("checkbox").first();
      await box.check();
      await p.getByRole("button", { name: "초기화", exact: true }).click();
      const dlg = p.getByRole("dialog", { name: "부장 계정 초기화" });
      await expect(dlg).toBeVisible();
      await check(p, { scope: '[role="dialog"]', full: false });
      await dlg.getByRole("button", { name: "취소" }).click();
      await expect(dlg).toHaveCount(0);
      await box.uncheck();
    },
  },
  { id: "chair-registrations", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app/registrations", "등록 승인"); await check(p); } },
  {
    id: "chair-tab-menu",
    phoneOnly: true,
    run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app", "결재 대기"); await withMenu(p, "위원회", check); },
  },

  // ---- finance (재정부)
  { id: "finance-queue", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/app", "결재 대기", sees(seed.finance.no)); await check(p); } },
  {
    id: "finance-history",
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, "/app/history", "청구서 검색", sees(seed.long.no));
      await check(p, { focus: FOCUS_SEL });
    },
  },
  {
    id: "finance-history-filtered",
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, `/app/history?from=${pastDate(30)}&to=${pastDate(0)}&committee=${COMMITTEE.code}&dept=${COMMITTEE.deptCode}`, "청구서 검색", sees(seed.long.no));
      await check(p, { focus: FOCUS_SEL });
    },
  },
  {
    id: "finance-payments",
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, "/finance/payments", "수표 발송과 입금", sees(seed.long.payeeNameEn));
      await check(p);
    },
  },
  {
    id: "finance-payments-selected",
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, "/finance/payments", "수표 발송과 입금", sees(seed.long.payeeNameEn));
      await p.locator("label", { hasText: seed.long.no }).locator('input[type="checkbox"]').check();
      await expect(p.locator("#checkNumber")).toBeVisible();
      await check(p, { focus: 'main input[type="date"], main select, #checkNumber, #amount' });
    },
  },
  {
    id: "finance-payments-sent-tab",
    run: async ({ actor }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, "/finance/payments", "수표 발송과 입금");
      await p.getByRole("tab", { name: /발송한 수표|입금/ }).first().click();
      await expect(p.getByRole("heading", { name: /입금 대기/ })).toBeVisible();
      await check(p);
    },
  },
  { id: "finance-claim-long", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, `/app/claims/${seed.long.id}`, seed.long.no, sees(LONG.nameEn)); await check(p); } },
  { id: "finance-claim-review", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, `/app/claims/${seed.finance.id}`, seed.finance.no); await check(p); } },
  { id: "finance-duplicates", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, `/finance/claims/${seed.finance.id}/duplicates`, "중복 영수증 비교"); await check(p); } },
  { id: "finance-print", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, `/app/claims/${seed.long.id}/print`, /지출 청구서/, sees(LONG.nameEn)); await check(p); } },
  { id: "finance-csv", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/finance/csv", "CSV 내려받기"); await check(p, { focus: FOCUS_SEL }); } },
  {
    id: "finance-codes",
    run: async ({ actor }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, "/finance/codes", "항목 코드");
      // Pick department 2.1 (phone: select; wider: the tree) so the item list is filled.
      const pick = p.locator("#pick-dept");
      if (await pick.isVisible()) await pick.selectOption(COMMITTEE.deptCode);
      else await p.getByRole("navigation", { name: "부서 목록" }).getByRole("button", { name: new RegExp(`^${COMMITTEE.deptCode.replace(".", "\\.")} `) }).click();
      await sees(COMMITTEE.itemCode)(p);
      await check(p, { focus: FOCUS_SEL });
    },
  },
  { id: "finance-aliases", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/finance/aliases", "상호 별칭"); await check(p); } },
  { id: "finance-audit-log", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/admin/audit", "감사 기록"); await check(p, { focus: FOCUS_SEL }); } },
  { id: "finance-me", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/me", "내 정보"); await check(p); } },
  {
    id: "finance-name-menu",
    run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/app", "결재 대기"); await withMenu(p, `${ACCOUNTS.finance.holderName} 메뉴`, check); },
  },
  {
    id: "finance-tab-menu",
    phoneOnly: true,
    run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.finance); await go(p, "/app", "결재 대기"); await withMenu(p, "더보기", check); },
  },
];

/** An unregistered dept account for the registration form screen (made once, real create path). */
async function auditUnregistered(): Promise<string> {
  const accountId = "audit-register";
  const { ensureAccounts } = fnLib("accounts/create.js");
  await ensureAccounts([{ accountId, accountType: "dept", scopeCode: "2.3", label: "미디어부 부장" }], "system");
  return accountId;
}

const AUDIT_ADMIN = { accountId: "admin-8", uid: "audit-uid-admin-8" };
const MUST_CHANGE = { accountId: "audit-must-change", uid: "audit-uid-must-change" };

/** A login with an admin-set default password (mustChange): set again for every run. Returns the password. */
async function auditMustChange(): Promise<string> {
  await seedStaffAccount({ ...AUDIT_ADMIN, accountType: "admin", scopeCode: null, label: "관리자", holderName: "점검 관리자", loginId: loginIdOf(AUDIT_ADMIN.accountId) });
  await seedStaffAccount({ ...MUST_CHANGE, accountType: "dept", scopeCode: "2.3", label: "미디어부 부장", holderName: LONG.nameKo, loginId: loginIdOf(MUST_CHANGE.accountId), password: "Audit-before-2026!" });
  const { adminSetPasswordsDef } = fnLib("accounts/adminPasswords.js");
  const r = await adminSetPasswordsDef.handler(adminRequest({ accountIds: [MUST_CHANGE.accountId], mode: "default", requestId: randomUUID() }, AUDIT_ADMIN.uid));
  if (r.results[0]?.outcome !== "success") throw new Error(`admin set failed: ${JSON.stringify(r.results[0])}`);
  return process.env.ACCOUNT_DEFAULT_PASSWORD ?? "epc123";
}

const promisedFor = (m: AuditMeta) => SCREENS.filter((s) => !s.phoneOnly || m.width < 640);

test("layout audit", async ({ page, browser, browserName }, info: TestInfo) => {
  test.setTimeout(1_800_000);
  const project = info.project.name;
  const meta = AUDIT_PROJECTS[project];
  expect(meta, `project ${project} is not in AUDIT_PROJECTS`).toBeTruthy();
  // F4: the engine must be the promised one (device presets carry their own default engine).
  expect(browserName).toBe(meta.engine);
  expect(page.viewportSize()?.width).toBe(meta.width);
  await clearRateLimits();
  const seed = readSeed();
  const shots = shotsDir();
  // Claimant language (design 8.3.7): stored before any page script runs. Only this page (the claimant one).
  await page.addInitScript((l) => localStorage.setItem("epc.lang", l), AUDIT_LANG);

  const sessions = new Map<string, Page>();
  let current: Page = page;
  const actor = async (a: E2EAccount) => {
    let p = sessions.get(a.accountId);
    if (!p) {
      p = await newActor(browser as Browser, info);
      await login(p, a);
      sessions.set(a.accountId, p);
    }
    current = p;
    return p;
  };

  const freshPages: Page[] = [];
  const fresh = async () => {
    const p = await newActor(browser as Browser, info);
    freshPages.push(p);
    current = p;
    return p;
  };
  let actionPage: Page | undefined;
  const claimActionPage = async () => {
    if (!actionPage) {
      actionPage = await fresh();
      await actionPage.addInitScript((l) => localStorage.setItem("epc.lang", l), AUDIT_LANG);
    }
    current = actionPage;
    return actionPage;
  };

  const promised = promisedFor(meta);
  const report: Record<string, { url: string; violations: Violation[] }> = {};
  const errors: Record<string, string> = {};
  for (const s of promised) {
    let measured = false;
    current = page;
    const check: Check = async (p, o = {}) => {
      await settle(p);
      const v = await measure(p, o.scope);
      await p.screenshot({ path: resolve(shots, `${project}__${s.id}.png`), fullPage: o.full ?? true });
      if (o.focus) v.push(...(await focusChecks(p, o.focus)));
      report[s.id] = { url: new URL(p.url()).pathname, violations: v };
      measured = true;
    };
    try {
      await test.step(s.id, () => s.run({ page, seed, meta, actor, fresh, claimActionPage }, check));
      if (!measured) errors[s.id] = "screen ran but was never measured";
    } catch (e) {
      errors[s.id] = String((e as Error).message ?? e).replace(/\u001b\[[0-9;]*m/g, "").split("\n").slice(0, 3).join(" ");
      await current.screenshot({ path: resolve(shots, `${project}__${s.id}__ERROR.png`) }).catch(() => undefined);
    }
  }
  for (const p of [...sessions.values(), ...freshPages]) await p.context().close();

  const missing = promised.map((s) => s.id).filter((id) => !report[id]);
  const violations = Object.entries(report).flatMap(([id, r]) => r.violations.map((v) => `${id}: [${v.rule}] ${v.detail}`));
  mkdirSync(OUT, { recursive: true });
  writeFileSync(
    resolve(OUT, `report-${project}.json`),
    JSON.stringify(
      {
        project,
        runId: process.env.AUDIT_RUN_ID ?? null,
        engine: browserName,
        viewport: page.viewportSize(),
        reflow: !!meta.reflow,
        promised: promised.map((s) => s.id),
        missing,
        errors,
        excluded: ADMIN_EXCLUDED.map((screen) => ({ screen, reason: "excluded: admin (no admin TOTP in the emulator)" })),
        violationCount: violations.length,
        screens: report,
      },
      null,
      1,
    ),
  );
  expect.soft(missing, `promised screens not reached (${project}): ${JSON.stringify(errors)}`).toEqual([]);
  expect(violations, `layout violations (${project}), see ${OUT}/report-${project}.json`).toEqual([]);
});
