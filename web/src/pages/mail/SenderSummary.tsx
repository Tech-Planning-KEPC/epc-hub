import type { SenderConfig } from "./types";

export function SenderSummary({ cfg }: { cfg: SenderConfig | null }) {
  if (!cfg) return <p className="warn">설정되어 있지 않습니다.</p>;
  return (
    <dl className="stack" style={{ margin: 0 }}>
      <div><span className="muted">보내는 주소 · </span>{cfg.fromName} &lt;{cfg.fromAddress}&gt;</div>
      <div><span className="muted">발송 사서함 · </span>{cfg.smtpUser}</div>
      <div><span className="muted">앱 비밀번호 버전 · </span>{cfg.secretVersion}</div>
    </dl>
  );
}
