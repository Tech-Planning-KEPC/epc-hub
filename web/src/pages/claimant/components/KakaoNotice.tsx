// KakaoTalk in-app browser notice (design.md 3.1). Shown only inside KakaoTalk.
import { useState } from "react";
import { Button, Notice, buttonClass } from "../../../ui";

export const isKakao = () => /KAKAOTALK/i.test(navigator.userAgent);

export function KakaoNotice() {
  const [copied, setCopied] = useState(false);
  if (!isKakao()) return null;
  const url = window.location.origin + window.location.pathname;
  return (
    <Notice tone="warn" title="카카오톡 안에서 열었습니다" className="claimant-notice">
      <p>잘 안 되면 외부 브라우저로 열어 주세요.</p>
      <div className="row">
        <a className={buttonClass()} href={`kakaotalk://web/openExternal?url=${encodeURIComponent(url)}`}>
          외부 브라우저로 열기
        </a>
        <Button
          variant="text"
          onClick={async () => {
            await navigator.clipboard?.writeText(url).catch(() => undefined);
            setCopied(true);
          }}
        >
          {copied ? "주소를 복사했습니다" : "주소 복사"}
        </Button>
      </div>
    </Notice>
  );
}
