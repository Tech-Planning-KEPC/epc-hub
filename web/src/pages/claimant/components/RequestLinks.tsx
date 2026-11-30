// [링크 다시 받기] (design.md 10.3 requestClaimLinks): verify the email, then the server mails fresh links for
// what can be done now. The screen always shows the same text.
import { useState } from "react";
import { call } from "../../../lib/api";
import { ensureAnonymous, StaffSessionError } from "../lib/anon";
import { EmailVerify } from "./EmailVerify";
import { StaffNotice } from "./StaffNotice";

export function RequestLinks({ title = "링크 다시 받기" }: { title?: string }) {
  const [open, setOpen] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function start() {
    setOpen(true);
    setErr(null);
    try {
      await ensureAnonymous();
      setDraftId((await call<{ draftId: string }>("createDraft", {})).draftId);
    } catch (e) {
      setErr(e instanceof StaffSessionError ? "staff" : "지금은 시작할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
    }
  }

  if (sent) {
    return <div className="card ok">확인된 이메일로 링크 발송을 요청했습니다. 청구가 있으면 몇 분 안에 도착합니다.</div>;
  }
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>{title}</h2>
      <p className="muted" style={{ margin: 0 }}>
        이메일을 확인하면 그 이메일로 접수된 진행 중인 청구의 조회·수정·디파짓 링크를 새로 보내 드립니다.
      </p>
      {!open && <button className="btn" onClick={start}>이메일로 링크 받기</button>}
      {err === "staff" ? <StaffNotice /> : err && <p className="error">{err}</p>}
      {draftId && (
        <EmailVerify
          draftId={draftId}
          publicDevice={false}
          onVerified={async () => {
            await call("requestClaimLinks", { draftId }).catch(() => undefined);
            setSent(true);
          }}
        />
      )}
    </section>
  );
}
