// Layout audit (design 8.3.6 점검 도구, 30th review F4·F6). Opens every promised screen and state for one
// project (engine × width), measures rules ①–⑤ (audit-lib.ts), writes <AUDIT>/report-<project>.json and a
// screenshot per screen, then FAILS if any violation was found or any promised screen was not reached.
// Run: scripts/e2e-audit.sh   (or, with emulators running: npm run audit -w tests/e2e)
// AUDIT_LANG=en scripts/e2e-audit.sh: the claimant screens in English (design 8.3.7; the choice is put in localStorage
// before the first claimant page loads). Staff screens use their own contexts and stay Korean.
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { clearRateLimits } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE, type E2EAccount } from "../helpers/accounts";
import { attachFile, chooseDepartment, fillClaimant, pastDate, randomLetters, receiptCard, UI_TEXT, uniqueEmail, verifyEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { login, newActor } from "../helpers/staff";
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
}
interface Screen {
  id: string;
  /** Key screen: also in the 320px reflow run. */
  key?: boolean;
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
  { id: "home", key: true, run: async ({ page }, check) => { await page.goto("/"); await expect(page.getByRole("link", { name: T.newClaim })).toBeVisible(); await check(page); } },
  { id: "claim-new-email", key: true, run: async ({ page }, check) => { await page.goto("/claim/new"); await expect(page.getByRole("heading", { name: T.verifyTitle })).toBeVisible(); await check(page); } },
  {
    id: "claim-new-form",
    key: true,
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
  { id: "login-initial", run: async ({ page }, check) => { await go(page, "/login/initial", "처음 로그인 (담당자 등록)"); await check(page); } },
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

  // ---- chair (위원장)
  { id: "chair-queue", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app", "결재 대기", sees(seed.chair.no)); await check(p); } },
  { id: "chair-history", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app/history", "청구 이력", sees(seed.long.no)); await check(p, { focus: FOCUS_SEL }); } },
  { id: "chair-claim", run: async ({ actor, seed }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, `/app/claims/${seed.chair.id}`, seed.chair.no); await check(p); } },
  { id: "chair-committee", run: async ({ actor }, check) => { const p = await actor(ACCOUNTS.chair); await go(p, "/app/committee", "우리 위원회 부서", sees("2.1")); await check(p); } },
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
    key: true,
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
    key: true,
    run: async ({ actor, seed }, check) => {
      const p = await actor(ACCOUNTS.finance);
      await go(p, "/finance/payments", "수표 발송과 입금", sees(seed.long.payeeNameEn));
      await check(p);
    },
  },
  {
    id: "finance-payments-selected",
    key: true,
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

const promisedFor = (m: AuditMeta) => SCREENS.filter((s) => (m.reflow ? s.key : true) && (!s.phoneOnly || m.width < 640));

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
      await test.step(s.id, () => s.run({ page, seed, meta, actor }, check));
      if (!measured) errors[s.id] = "screen ran but was never measured";
    } catch (e) {
      errors[s.id] = String((e as Error).message ?? e).replace(/\u001b\[[0-9;]*m/g, "").split("\n").slice(0, 3).join(" ");
      await current.screenshot({ path: resolve(shots, `${project}__${s.id}__ERROR.png`) }).catch(() => undefined);
    }
  }
  for (const p of sessions.values()) await p.context().close();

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
