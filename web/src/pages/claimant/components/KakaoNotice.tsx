// KakaoTalk in-app browser notice (design.md 3.1). Shown only inside KakaoTalk.
import { useState } from "react";
import { Button, Notice, buttonClass } from "../../../ui";
import { useT } from "../../../i18n";

export const isKakao = () => /KAKAOTALK/i.test(navigator.userAgent);

export function KakaoNotice() {
  const t = useT();
  const [copied, setCopied] = useState(false);
  if (!isKakao()) return null;
  const url = window.location.origin + window.location.pathname;
  return (
    <Notice tone="warn" title={t("kakao.title")} className="claimant-notice">
      <p>{t("kakao.body")}</p>
      <div className="row">
        <a className={buttonClass()} href={`kakaotalk://web/openExternal?url=${encodeURIComponent(url)}`}>
          {t("kakao.open")}
        </a>
        <Button
          variant="text"
          onClick={async () => {
            await navigator.clipboard?.writeText(url).catch(() => undefined);
            setCopied(true);
          }}
        >
          {copied ? t("kakao.copied") : t("kakao.copy")}
        </Button>
      </div>
    </Notice>
  );
}
