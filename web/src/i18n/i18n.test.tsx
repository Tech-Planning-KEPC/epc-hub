import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ko } from "./ko";
import { en } from "./en";
import {
  ClaimantLang, LANG_STORAGE_KEY, LangProvider, LangScope, formatDate, longDate, makeT, readStoredLang, shortDate, translate, useT,
  writeStoredLang,
} from "./index";
import { LanguageToggle } from "../ui/LanguageToggle";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("message tables (design 8.3.7)", () => {
  it("ko and en have the same keys", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort());
  });

  it("no value is empty", () => {
    for (const [k, v] of [...Object.entries(ko), ...Object.entries(en)]) expect(v.trim(), k).not.toBe("");
  });

  it("both languages use the same {placeholders}", () => {
    for (const k of Object.keys(ko) as (keyof typeof ko)[]) {
      const koP = placeholders(ko[k]);
      const enP = placeholders(en[k]);
      // Dates: ko uses the month number, en the month name.
      if (k === "c.date" || k === "c.shortDate") continue;
      expect(enP, k).toEqual(koP);
    }
  });
});

describe("translate", () => {
  it("fills {name} placeholders and keeps unknown ones", () => {
    expect(translate("ko", "rc.title", { n: 2 })).toBe("영수증 2");
    expect(translate("en", "rc.title", { n: 2 })).toBe("Receipt 2");
    expect(translate("en", "rc.title")).toBe("Receipt {n}");
  });

  it("formats dates per language", () => {
    expect(longDate(makeT("ko"), "2026-12-02")).toBe("2026년 12월 2일");
    expect(longDate(makeT("en"), "2026-12-02")).toBe("Dec 2, 2026");
    expect(formatDate("ko", "2026-12-02")).toBe("2026-12-02");
    expect(formatDate("en", "2026-12-02")).toBe("Dec 2, 2026");
    const noon = Date.UTC(2026, 11, 1, 20); // Dec 1, 12:00 in Los Angeles
    expect(shortDate(makeT("ko"), noon)).toBe("12월 1일");
    expect(shortDate(makeT("en"), noon)).toBe("Dec 1");
  });
});

/** A Map-backed localStorage for node. */
function fakeStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    length: 0,
  } as Storage;
}

describe("language choice storage and toggle", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to Korean and remembers the choice in localStorage", () => {
    const store = fakeStorage();
    vi.stubGlobal("localStorage", store);
    expect(readStoredLang()).toBe("ko");
    writeStoredLang("en");
    expect(store.getItem(LANG_STORAGE_KEY)).toBe("en");
    expect(readStoredLang()).toBe("en");
    store.setItem(LANG_STORAGE_KEY, "fr");
    expect(readStoredLang()).toBe("ko");
  });

  it("the toggle shows the stored language as pressed on the next visit", () => {
    const store = fakeStorage();
    vi.stubGlobal("localStorage", store);
    const render = () =>
      renderToStaticMarkup(
        <LangProvider>
          <ClaimantLang>
            <LanguageToggle />
          </ClaimantLang>
        </LangProvider>,
      );
    expect(render()).toMatch(/aria-pressed="true"[^>]*>한글</);
    writeStoredLang("en"); // what a click on [English] does (LangProvider.setLang)
    const html = render();
    expect(html).toMatch(/aria-pressed="true"[^>]*>English</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>한글</);
  });

  it("staff screens stay Korean whatever is stored", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    writeStoredLang("en");
    function Label() {
      return <span>{useT()("kit.cancel")}</span>;
    }
    const outside = renderToStaticMarkup(<LangProvider><Label /></LangProvider>);
    const staff = renderToStaticMarkup(<LangProvider><ClaimantLang><LangScope lang="ko"><Label /></LangScope></ClaimantLang></LangProvider>);
    const claimant = renderToStaticMarkup(<LangProvider><ClaimantLang><Label /></ClaimantLang></LangProvider>);
    expect(outside).toBe("<span>취소</span>");
    expect(staff).toBe("<span>취소</span>");
    expect(claimant).toBe("<span>Cancel</span>");
  });
});
