// Layout audit measurement (design 8.3.6 점검 도구, 30th review F4·F6). Shared by audit.spec.ts / audit.seed.ts /
// audit.teardown.ts. Rules:
//   ① overlap  — two boxes (not nested) overlap by more than 15% of the smaller box
//   ② control  — a key control (input, select, textarea, button, label) overlaps another control or a text box by
//                more than 2px in both directions
//   ③ off-screen — a box runs past the left or right edge of the viewport (boxes inside a horizontal scroll or
//                clip container are judged by that container, e.g. tables, photo galleries)
//   ④ page-scroll — the whole page scrolls sideways
//   ⑤ focus-covered — a fixed/sticky layer (top bar, tab bar, total bar) covers the focused input
//   ⑥ text — rendered text exceeds a control's border or a currency amount wraps onto another line
// Boxes in different fixed/sticky layers are not compared with each other (a bar over scrolled content is fine).
// Every rule is a violation; intentional overlaps are listed in ALLOWED_OVERLAPS, scoped to the component.
import type { Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** AUDIT_LANG=en: claimant screens are audited in English (design 8.3.7); staff screens stay Korean. */
export const AUDIT_LANG: "ko" | "en" = process.env.AUDIT_LANG === "en" ? "en" : "ko";
export const OUT = resolve(process.env.AUDIT ?? resolve(import.meta.dirname, AUDIT_LANG === "en" ? "../test-results-audit-en" : "../test-results-audit"));
export const shotsDir = () => {
  const d = resolve(OUT, "shots");
  mkdirSync(d, { recursive: true });
  return d;
};

// ---- seed data (written by audit.seed.ts) ----
export interface SeedClaim {
  id: string;
  no: string;
  email: string;
}
export interface Seed {
  long: SeedClaim & { viewUrl: string; payeeNameEn: string };
  rejected: SeedClaim & { editUrl: string };
  dept: SeedClaim & { viewUrl: string };
  chair: SeedClaim;
  finance: SeedClaim;
  sent: SeedClaim & { depositUrl: string; checkNumber: string };
}

export const SEED_FILE = resolve(OUT, "seed.json");
export const readSeed = (): Seed => JSON.parse(readFileSync(SEED_FILE, "utf8"));

/** Long texts for the "긴 이름표·긴 상호" state. */
export const LONG = {
  merchant: (suffix: string) => `Smart and Final Extra Supermarket Koreatown ${suffix}`, // ≥ 30 chars, ≤ 60
  description: "주일 예배 후 친교 다과와 성찬 준비 물품 구입 (생수, 종이컵, 냅킨, 과일)",
  nameKo: "남궁선우제갈황보 길동",
  nameEn: "MAXIMILIANO ALEXANDER CHRISTOPHERSON WASHINGTON",
};

export interface AuditMeta {
  engine: "chromium" | "webkit";
  width: number;
  height: number;
  /** Desktop engine at 320px to check narrow layout without device emulation. */
  reflow?: boolean;
}

/** Every project the audit promises (design 8.3.6 범위). The teardown fails the run if one did not report. */
export const AUDIT_PROJECTS: Record<string, AuditMeta> = {
  "chromium-360": { engine: "chromium", width: 360, height: 740 },
  "chromium-390": { engine: "chromium", width: 390, height: 844 },
  "chromium-820": { engine: "chromium", width: 820, height: 1180 },
  "chromium-1000": { engine: "chromium", width: 1000, height: 800 },
  "chromium-1280": { engine: "chromium", width: 1280, height: 800 },
  "webkit-390": { engine: "webkit", width: 390, height: 844 },
  "webkit-440": { engine: "webkit", width: 440, height: 956 },
  "webkit-820": { engine: "webkit", width: 820, height: 1180 },
  "chromium-320-reflow": { engine: "chromium", width: 320, height: 640, reflow: true },
};

/** Admin screens cannot be reached in the emulator (admin TOTP, production rules): reported as excluded. */
export const ADMIN_EXCLUDED = [
  "/admin", "/admin/queue", "/admin/accounts", "/admin/codes", "/admin/mail", "/admin/mail/jobs", "/admin/ocr",
  "/admin/qr", "/admin/signatures", "admin: /app/history (claim search), /app/committee, /app/registrations, menus",
];

/**
 * Intentional overlaps, scoped to the component. A pair is allowed when one box matches `a` and the other `b`
 * (either order; `closest()` is used, so a selector matches the element or any ancestor).
 */
export const ALLOWED_OVERLAPS: { a: string; b: string; why: string }[] = [
  { a: ".file-thumb .thumb-remove", b: ".file-thumb", why: "photo thumbnail delete button sits on the thumbnail corner" },
  { a: ".file-thumb .thumb-status", b: ".file-thumb .thumb-open", why: "upload status strip over the thumbnail bottom" },
  { a: ".code-boxes input", b: ".code-boxes .code-cells", why: "one transparent code input over the six drawn boxes" },
  { a: ".ui-badge", b: ".ui-list-row, .list-item", why: "status badge inside a list row" },
];

export interface Violation {
  rule: "overlap" | "control" | "offscreen" | "page-scroll" | "focus-covered" | "text-overflow" | "amount-wrap";
  detail: string;
}

/** Wait until the screen is really there: heading (and data) visible, images decoded, fonts applied. */
export async function settle(page: Page) {
  await page
    .waitForFunction(() => [...document.images].every((i) => i.complete), null, { timeout: 15_000 })
    .catch(() => undefined);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Two frames so layout after font swap / late state is painted (not a fixed sleep).
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

/** Measure rules ①–④ in the page. `scope`: only boxes inside this element (an open menu or sheet). */
export async function measure(page: Page, scope?: string): Promise<Violation[]> {
  return page.evaluate(
    ({ scope, allow }) => {
      type V = Omit<Violation, "rule"> & { rule: Exclude<Violation["rule"], "focus-covered"> };
      const out: V[] = [];
      const vw = document.documentElement.clientWidth;
      const root: Element | null = scope ? document.querySelector(scope) : document.body;
      if (!root) return [{ rule: "overlap", detail: `scope ${scope} not found` }] as V[];
      const KEY = 'input:not([type="hidden"]),select,textarea,button,label';
      const BOX = `${KEY},a,h1,h2,h3,h4,h5,h6,p,img,canvas,legend,th,td,dt,dd,.ui-badge,[role="tab"]`;
      const css = (el: Element) => getComputedStyle(el);
      const shown = (el: Element) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 2 || r.height <= 2) return false;
        const anyEl = el as Element & { checkVisibility?: (o: object) => boolean };
        if (anyEl.checkVisibility && !anyEl.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        const cs = css(el);
        return cs.visibility !== "hidden" && cs.display !== "none" && !el.closest(".sr-only,[hidden]");
      };
      const ownText = (el: Element) => [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "");
      const label = (el: Element) => {
        const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
        const t = (el.getAttribute("aria-label") || (el as HTMLInputElement).placeholder || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
        return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls}${t ? ` "${t}"` : ""}`;
      };
      /** Nearest fixed/sticky ancestor-or-self: boxes are compared only within the same layer. */
      const layerOf = (el: Element): Element | null => {
        for (let n: Element | null = el; n && n !== document.documentElement; n = n.parentElement) {
          const p = css(n).position;
          if (p === "fixed" || p === "sticky") return n;
        }
        return null;
      };
      /** Clip container (overflow-x not visible) between el and the page root, if any. */
      const clipOf = (el: Element): Element | null => {
        for (let n = el.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
          if (css(n).overflowX !== "visible") return n;
        }
        return null;
      };
      const allowed = (a: Element, b: Element) =>
        allow.some((p) => (a.closest(p.a) && b.closest(p.b)) || (b.closest(p.a) && a.closest(p.b)));
      // Visible part of a box: clipped by every overflow ancestor (scrolled-out cells do not count).
      const visibleRects = (el: Element): DOMRect[] => {
        const display = css(el).display;
        let rects = display === "inline" ? [...el.getClientRects()] : [el.getBoundingClientRect()];
        for (let n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
          const cs = css(n);
          if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
          const c = n.getBoundingClientRect();
          rects = rects
            .map((r) => {
              const l = cs.overflowX === "visible" ? r.left : Math.max(r.left, c.left);
              const rr = cs.overflowX === "visible" ? r.right : Math.min(r.right, c.right);
              const t = cs.overflowY === "visible" ? r.top : Math.max(r.top, c.top);
              const b = cs.overflowY === "visible" ? r.bottom : Math.min(r.bottom, c.bottom);
              return new DOMRect(l, t, rr - l, b - t);
            })
            .filter((r) => r.width > 0 && r.height > 0);
          if (!rects.length) break;
        }
        return rects;
      };

      const all = [...root.querySelectorAll("*")];
      if (scope) all.unshift(root);
      // A box can fit the viewport while its rendered text paints on top of a sibling.
      const amounts = ".claim-total > strong, .ui-listrow-amount, .view-amount, .view-claims > li > strong";
      const textContainers = `button, .btn, label, .ui-badge, .ui-bottombar-summary, .thumb-status, ${amounts}`;
      const range = document.createRange();
      for (const el of all) {
        if (!el.matches(textContainers) || !shown(el)) continue;
        const bounds = el.getBoundingClientRect();
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const parent = node.parentElement;
          if (!node.textContent?.trim() || !parent || parent instanceof SVGElement || !shown(parent)) continue;
          if (parent.closest(textContainers) !== el) continue;
          if (css(parent).textOverflow === "ellipsis" && css(parent).overflowX === "hidden") continue;
          range.selectNodeContents(node);
          const lines = [...range.getClientRects()].filter((r) => r.width > 0);
          if (el.matches(amounts) && lines.some((r) => Math.abs(r.top - lines[0].top) > 2)) {
            out.push({ rule: "amount-wrap", detail: label(el) });
            break;
          }
          const overflow = lines.some((r) =>
            (r.left < bounds.left - 2 || r.right > bounds.right + 2 || r.top < bounds.top - 2 || r.bottom > bounds.bottom + 2));
          if (overflow) {
            out.push({ rule: "text-overflow", detail: label(el) });
            break;
          }
        }
      }
      const boxes = all
        .filter((el) => (el.matches(BOX) || ownText(el)) && !(el instanceof SVGElement) && shown(el))
        .map((el) => ({ el, key: el.matches(KEY), layer: layerOf(el), rects: visibleRects(el) }))
        .filter((b) => b.rects.length > 0);

      // ① ② overlaps
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i], b = boxes[j];
          if (a.layer !== b.layer) continue;
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          let best = { w: 0, h: 0, ratio: 0 };
          for (const ra of a.rects)
            for (const rb of b.rects) {
              const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
              const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
              if (w <= 0 || h <= 0) continue;
              const ratio = (w * h) / Math.min(ra.width * ra.height, rb.width * rb.height);
              if (ratio > best.ratio) best = { w, h, ratio };
            }
          if (best.ratio === 0) continue;
          const keyPair = a.key || b.key;
          const isControl = keyPair && best.w > 2 && best.h > 2;
          const isOverlap = best.w > 2 && best.h > 2 && best.ratio > 0.15;
          if (!isControl && !isOverlap) continue;
          if (allowed(a.el, b.el)) continue;
          out.push({
            rule: isControl ? "control" : "overlap",
            detail: `${label(a.el)} × ${label(b.el)} (${Math.round(best.w)}×${Math.round(best.h)}px, ${Math.round(best.ratio * 100)}%)`,
          });
        }
      }

      // ③ off-screen (left or right): outermost offending box not inside a scroll/clip container.
      const offending = new Set<Element>();
      for (const el of all) {
        if (el instanceof SVGElement && el.tagName.toLowerCase() !== "svg") continue;
        if (!shown(el) || clipOf(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.left >= -1 && r.right <= vw + 1) continue;
        offending.add(el);
        if (el.parentElement && offending.has(el.parentElement)) continue;
        out.push({ rule: "offscreen", detail: `${label(el)} left=${Math.round(r.left)} right=${Math.round(r.right)} viewport=${vw}` });
      }

      // ④ page scrolls sideways
      if (!scope) {
        const sw = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
        if (sw > window.innerWidth + 1) out.push({ rule: "page-scroll", detail: `page scrollWidth ${sw} > ${window.innerWidth}` });
      }
      return out;
    },
    { scope, allow: ALLOWED_OVERLAPS.map(({ a, b }) => ({ a, b })) },
  );
}

/**
 * ⑤ Focus each matching control (date inputs, selects on search/form screens) from the top of the page and check
 * that no fixed/sticky bar covers it.
 */
export async function focusChecks(page: Page, selector: string): Promise<Violation[]> {
  const out: Violation[] = [];
  const els = page.locator(selector);
  const n = await els.count();
  for (let i = 0; i < n; i++) {
    const el = els.nth(i);
    if (!(await el.isVisible())) continue;
    await page.evaluate(() => window.scrollTo(0, 0));
    await el.focus();
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    const hit = await page.evaluate(() => {
      const a = document.activeElement;
      if (!a || a === document.body) return "focus did not land";
      const r = a.getBoundingClientRect();
      const name = `${a.tagName.toLowerCase()}${a.id ? "#" + a.id : ""}${(a as HTMLInputElement).type ? `[${(a as HTMLInputElement).type}]` : ""}`;
      if (r.bottom <= 0 || r.top >= window.innerHeight) return `${name} not scrolled into view (top=${Math.round(r.top)})`;
      for (const el of document.querySelectorAll("body *")) {
        const cs = getComputedStyle(el);
        if (cs.position !== "fixed" && cs.position !== "sticky") continue;
        if (el.contains(a) || a.contains(el) || cs.visibility === "hidden" || cs.display === "none") continue;
        if (el.closest('[aria-live],[role="status"],[role="alert"]')) continue;
        const b = el.getBoundingClientRect();
        const w = Math.min(r.right, b.right) - Math.max(r.left, b.left);
        const h = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
        if (w > 2 && h > 2) {
          const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
          return `${name} covered by ${el.tagName.toLowerCase()}${cls ? "." + cls : ""} (${Math.round(w)}×${Math.round(h)}px)`;
        }
      }
      return null;
    });
    if (hit) out.push({ rule: "focus-covered", detail: hit });
  }
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  await page.evaluate(() => window.scrollTo(0, 0));
  return out;
}
