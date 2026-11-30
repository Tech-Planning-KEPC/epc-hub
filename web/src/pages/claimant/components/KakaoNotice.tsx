// KakaoTalk in-app browser notice (design.md 3.1). Shown only inside KakaoTalk.
import { useState } from "react";

export const isKakao = () => /KAKAOTALK/i.test(navigator.userAgent);

export function KakaoNotice() {
  const [copied, setCopied] = useState(false);
  if (!isKakao()) return null;
  const url = window.location.origin + window.location.pathname;
  return (
    <div className="card claimant-notice" role="note">
      <strong>카카오톡 안에서 열었습니다</strong>
      <p className="muted">
        사진 올리기나 확인이 잘 안 되면 외부 브라우저(사파리, 크롬)로 열어 주세요. 브라우저를 바꾸면 작성 중이던 내용과 올린 사진은
        이어지지 않습니다.
      </p>
      <div className="row">
        <a className="btn" href={`kakaotalk://web/openExternal?url=${encodeURIComponent(url)}`}>
          외부 브라우저로 열기
        </a>
        <button
          className="btn ghost"
          onClick={async () => {
            await navigator.clipboard?.writeText(url).catch(() => undefined);
            setCopied(true);
          }}
        >
          {copied ? "주소를 복사했습니다" : "주소 복사"}
        </button>
      </div>
      <p className="muted">문의: 재정부</p>
    </div>
  );
}
