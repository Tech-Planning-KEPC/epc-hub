// KakaoTalk in-app browser notice for the staff login / registration / password screens (design.md 3.1).
// Same behaviour as the claimant notice: shown only inside KakaoTalk, with "open in external browser",
// "copy address" and a contact.
import { useState } from "react";

export const isKakao = () => typeof navigator !== "undefined" && /KAKAOTALK/i.test(navigator.userAgent);

/**
 * `url` is the address to open outside KakaoTalk. Default: this page without query/hash. One-time link pages pass
 * their link (with #t=) because the token is removed from the address bar and sessionStorage does not move across
 * browsers.
 */
export function StaffKakaoNotice({ url }: { url?: string }) {
  const [copied, setCopied] = useState(false);
  if (!isKakao()) return null;
  const target = url ?? window.location.origin + window.location.pathname;
  return (
    <div className="card kakao-notice" role="note">
      <strong>카카오톡 안에서 열었습니다</strong>
      <p className="muted">로그인이나 확인이 잘 안 되면 외부 브라우저(사파리, 크롬)로 열어 주세요.</p>
      <div className="row">
        <a className="btn" href={`kakaotalk://web/openExternal?url=${encodeURIComponent(target)}`}>
          외부 브라우저로 열기
        </a>
        <button
          type="button"
          className="btn ghost"
          onClick={async () => {
            await navigator.clipboard?.writeText(target).catch(() => undefined);
            setCopied(true);
          }}
        >
          {copied ? "주소를 복사했습니다" : "주소 복사"}
        </button>
      </div>
      <p className="muted">문의: 관리자</p>
    </div>
  );
}
