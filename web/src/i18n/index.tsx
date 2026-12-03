// Claimant screen language: 한국어 / English (design 8.3.7). No external library.
//   - LangProvider (App root) keeps the chosen language (localStorage "epc.lang", default "ko").
//   - Only screens wrapped in <ClaimantLang> (home + claimant routes + /claim/deposit) use that choice; everywhere
//     else (login, staff screens) the language is "ko". StaffLayout additionally wraps its subtree in
//     <LangScope lang="ko">, so shared UI kit parts always speak Korean on staff screens.
//   - useT() → t(key, params) with {name} interpolation. ko.ts / en.ts have the same keys (en.ts is typed by ko.ts).
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ko, type MsgKey } from "./ko";
import { en } from "./en";

export type Lang = "ko" | "en";
export type { MsgKey };
export const LANGS: readonly Lang[] = ["ko", "en"];
export const LANG_STORAGE_KEY = "epc.lang";

const DICTS: Record<Lang, Record<MsgKey, string>> = { ko, en };

export type Params = Record<string, string | number>;

/** Looks up `key` in `lang` and fills {name} placeholders. */
export function translate(lang: Lang, key: MsgKey, params?: Params): string {
  const s = DICTS[lang][key] ?? ko[key] ?? key;
  if (!params) return s;
  return s.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

/** t(key, params); `t.lang` is the language it speaks (for date formats in helpers that take a t). */
export interface TFunc {
  (key: MsgKey, params?: Params): string;
  lang: Lang;
}

const tCache: Partial<Record<Lang, TFunc>> = {};
/** A t() for a fixed language (helpers outside React; tests; default "ko"). */
export function makeT(lang: Lang): TFunc {
  const hit = tCache[lang];
  if (hit) return hit;
  const f = ((key: MsgKey, params?: Params) => translate(lang, key, params)) as TFunc;
  f.lang = lang;
  return (tCache[lang] = f);
}
/** Korean t(): the default for lib helpers (keeps their old output). */
export const tKo: TFunc = makeT("ko");

/** True when `key` is a message key (e.g. an `err.<reason>` built at run time). */
export function hasKey(key: string): key is MsgKey {
  return Object.prototype.hasOwnProperty.call(ko, key);
}

// ---- storage -------------------------------------------------------------------------------------------------

export function readStoredLang(storage: Pick<Storage, "getItem"> | null = safeStorage()): Lang {
  try {
    return storage?.getItem(LANG_STORAGE_KEY) === "en" ? "en" : "ko";
  } catch {
    return "ko";
  }
}

export function writeStoredLang(lang: Lang, storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try {
    storage?.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    /* private mode etc.: the choice lasts for this page only */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

// ---- context -------------------------------------------------------------------------------------------------

interface StoreCtx {
  stored: Lang;
  setLang: (l: Lang) => void;
}
const Store = createContext<StoreCtx>({ stored: "ko", setLang: () => undefined });
/** The language in effect for this subtree; "ko" unless inside <ClaimantLang>. */
const Scope = createContext<Lang>("ko");

export function LangProvider({ children }: { children: ReactNode }) {
  const [stored, setStored] = useState<Lang>(() => readStoredLang());
  const setLang = useCallback((l: Lang) => {
    writeStoredLang(l);
    setStored(l);
  }, []);
  const value = useMemo(() => ({ stored, setLang }), [stored, setLang]);
  return <Store.Provider value={value}>{children}</Store.Provider>;
}

/** Claimant screens: use the chosen language and set <html lang> while mounted. */
export function ClaimantLang({ children }: { children: ReactNode }) {
  const { stored } = useContext(Store);
  useEffect(() => {
    document.documentElement.lang = stored;
    return () => {
      document.documentElement.lang = "ko";
    };
  }, [stored]);
  return <Scope.Provider value={stored}>{children}</Scope.Provider>;
}

/** Forces a language for a subtree (StaffLayout: "ko"). */
export function LangScope({ lang, children }: { lang: Lang; children: ReactNode }) {
  return <Scope.Provider value={lang}>{children}</Scope.Provider>;
}

/** The language in effect here and the setter of the stored choice. */
export function useLang(): { lang: Lang; setLang: (l: Lang) => void } {
  const lang = useContext(Scope);
  const { setLang } = useContext(Store);
  return { lang, setLang };
}

export function useT(): TFunc {
  return makeT(useContext(Scope));
}

// ---- dates ---------------------------------------------------------------------------------------------------

const TZ = "America/Los_Angeles";

/** Date + time of an event (ko: as before, e.g. "2026. 12. 2. 오후 3:04"; en: "Dec 2, 2026, 3:04 PM"). */
export function formatDateTime(lang: Lang, ms: number | null): string {
  if (ms === null) return "";
  return new Intl.DateTimeFormat(lang === "en" ? "en-US" : "ko-KR", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
}

/** A calendar date "YYYY-MM-DD" (ko: unchanged; en: "Dec 2, 2026"). Anything else is returned as is. */
export function formatDate(lang: Lang, ymd: string): string {
  if (lang !== "en") return ymd;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(d);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-04" → ko "2026년 3월 4일" / en "Mar 4, 2026"; "" for anything else. */
export function longDate(t: TFunc, ymd: string | null | undefined): string {
  const m = ymd ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd) : null;
  if (!m) return "";
  return t("c.date", { y: m[1], m: Number(m[2]), mon: MONTHS[Number(m[2]) - 1], d: Number(m[3]) });
}

/** Month and day of a time in church time (America/Los_Angeles): ko "12월 1일" / en "Dec 1". */
export function shortDate(t: TFunc, ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "numeric", day: "numeric" }).formatToParts(new Date(ms));
  const m = Number(parts.find((p) => p.type === "month")?.value ?? "0");
  const d = parts.find((p) => p.type === "day")?.value ?? "";
  return t("c.shortDate", { m, mon: MONTHS[m - 1] ?? "", d });
}
