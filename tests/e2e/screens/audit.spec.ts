// Layout audit (design 8.3.6): opens every screen at phone and desktop size and reports boxes that overlap each
// other or run off the screen, plus a full-page screenshot per screen. Not a test of behaviour.
//   AUDIT=<dir> npx playwright test -c screens/audit.config.ts
import { test, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { claimIdByNo, clearRateLimits } from "../helpers/admin";
import { ACCOUNTS, COMMITTEE } from "../helpers/accounts";
import { pastDate, randomAmount, randomMerchant, submitNewClaim, uniqueEmail } from "../helpers/claimant";
import { receiptJpeg } from "../helpers/images";
import { login, newActor } from "../helpers/staff";

const OUT = process.env.AUDIT ?? "audit";
const report: Record<string, unknown[]> = {};

/** Finds overlapping or off-screen boxes among visible controls and text, ignoring fixed/sticky layers. */
async function audit(page: Page, name: string) {
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  const found = await page.evaluate(() => {
    const sel = 'input:not([type="hidden"]),select,textarea,button,label,a,h1,h2,h3,p,img,.ui-badge,.badge,legend,th,td';
    const floating = (el: Element) => {
      for (let n: Element | null = el; n; n = n.parentElement) {
        const pos = getComputedStyle(n).position;
        if (pos === "fixed" || pos === "sticky") return true;
      }
      return false;
    };
    const els = [...document.querySelectorAll(sel)].filter((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 2 && r.height > 2 && cs.visibility !== "hidden" && cs.display !== "none" && !floating(el) && !el.closest(".sr-only,[hidden]");
    });
    const text = (el: Element) => `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} "${(el.textContent || (el as HTMLInputElement).placeholder || el.getAttribute("aria-label") || "").trim().slice(0, 30)}"`;
    const out: string[] = [];
    const sx = window.scrollX, sy = window.scrollY;
    const rects = els.map((el) => {
      const r = el.getBoundingClientRect();
      return { el, l: r.left + sx, t: r.top + sy, r: r.right + sx, b: r.bottom + sy };
    });
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      if (a.r > document.documentElement.clientWidth + 1) out.push(`OFF-SCREEN ${text(a.el)} right=${Math.round(a.r)}`);
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
        const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
        if (w <= 2 || h <= 2) continue;
        const small = Math.min((a.r - a.l) * (a.b - a.t), (b.r - b.l) * (b.b - b.t));
        if ((w * h) / small < 0.15) continue;
        out.push(`OVERLAP ${text(a.el)} × ${text(b.el)} (${Math.round(w)}×${Math.round(h)}px)`);
      }
    }
    if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push(`PAGE SCROLLS SIDEWAYS ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
    return out;
  });
  report[name] = found;
}

test("layout audit", async ({ page, browser }, info) => {
  await clearRateLimits();
  const tag = info.project.name;
  for (const [n, path] of [["home", "/"], ["claim-new", "/claim/new"], ["claim-view", "/claim/view"], ["login", "/login"], ["login-initial", "/login/initial"], ["password-forgot", "/password/forgot"]] as const) {
    await page.goto(path);
    await audit(page, `${tag}-${n}`);
  }
  const email = uniqueEmail(`audit-${tag}`);
  const { claimNo } = await submitNewClaim(page, {
    email,
    committee: COMMITTEE.code,
    dept: COMMITTEE.deptCode,
    receipts: [{ file: await receiptJpeg("audit"), date: pastDate(3), merchant: randomMerchant("Costco"), amount: randomAmount(), itemCode: COMMITTEE.itemCode, description: "점검" }],
    claimant: { nameKo: "홍길동", nameEn: "GILDONG HONG", phone: "213-555-0101" },
  });
  await audit(page, `${tag}-claim-done`);
  const claimId = await claimIdByNo(claimNo);

  const roles: [keyof typeof ACCOUNTS, string[]][] = [
    ["leader", ["/app", "/app/history", `/app/claims/${claimId}`, "/me"]],
    ["chair", ["/app", "/app/history", "/app/committee", "/app/registrations"]],
    ["finance", ["/app", "/app/history", "/finance/payments", "/finance/csv", "/finance/codes", "/finance/aliases", `/app/claims/${claimId}`, `/finance/claims/${claimId}/duplicates`, `/app/claims/${claimId}/print`]],
  ];
  for (const [role, paths] of roles) {
    const p = await newActor(browser, info);
    await login(p, ACCOUNTS[role]);
    for (const path of paths) {
      await p.goto(path);
      await audit(p, `${tag}-${role}${path.replace(/[/:]/g, "_").replace(claimId, "claim")}`);
    }
  }
  writeFileSync(`${OUT}/report-${tag}.json`, JSON.stringify(report, null, 1));
});
