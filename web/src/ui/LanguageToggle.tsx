// Claimant screen language toggle "한글 | English" (design 8.3.7). Two small buttons; the current one is bold and
// aria-pressed. Placed by AppHeader (claimant variant: right end of the logo row; home: top right corner).
import { LANGS, useLang, useT } from "../i18n";

export function LanguageToggle({ className }: { className?: string }) {
  const { lang, setLang } = useLang();
  const t = useT();
  return (
    <div role="group" aria-label={t("lang.group")} className={className ? `ui-lang ${className}` : "ui-lang"}>
      {LANGS.map((l, i) => (
        <span key={l} className="ui-lang-item">
          {i > 0 ? <span className="ui-lang-sep" aria-hidden="true">|</span> : null}
          <button
            type="button"
            lang={l}
            className={l === lang ? "ui-lang-btn is-current" : "ui-lang-btn"}
            aria-pressed={l === lang}
            onClick={() => setLang(l)}
          >
            {t(l === "ko" ? "lang.ko" : "lang.en")}
          </button>
        </span>
      ))}
    </div>
  );
}
