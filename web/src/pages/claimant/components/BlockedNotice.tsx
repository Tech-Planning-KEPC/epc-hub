// New-claim block notice (design.md 6.4 새 청구가 막히는 경우의 화면).
import { useState } from "react";
import { call } from "../../../lib/api";

export function BlockedNotice({ draftId }: { draftId: string }) {
  const [state, setState] = useState<"idle" | "busy" | "sent">("idle");
  return (
    <div className="card stack claimant-notice">
      <strong>아직 디파짓되지 않은 수표가 있습니다.</strong>
      <p style={{ margin: 0 }}>디파짓 후 [디파짓 완료]를 누르면 새 청구를 할 수 있습니다.</p>
      {state === "sent" ? (
        <p className="ok" style={{ margin: 0 }}>링크를 이메일로 보냈습니다.</p>
      ) : (
        <button
          className="btn primary"
          disabled={state === "busy"}
          onClick={async () => {
            setState("busy");
            await call("requestClaimLinks", { draftId }).catch(() => undefined);
            setState("sent");
          }}
        >
          디파짓 완료 링크를 이메일로 다시 받기
        </button>
      )}
    </div>
  );
}
