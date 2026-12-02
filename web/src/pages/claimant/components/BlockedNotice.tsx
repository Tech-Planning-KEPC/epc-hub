// New-claim block notice (design.md 6.4 새 청구가 막히는 경우의 화면, 6.7): a warning box with one action.
import { useState } from "react";
import { call } from "../../../lib/api";
import { Button, Notice } from "../../../ui";

export function BlockedNotice({ draftId }: { draftId: string }) {
  const [state, setState] = useState<"idle" | "busy" | "sent">("idle");
  return (
    <Notice tone="warn" title="아직 디파짓되지 않은 수표가 있습니다." className="claimant-notice" live>
      <p>디파짓 후 [디파짓 완료]를 누르면 새 청구를 할 수 있습니다.</p>
      {state === "sent" ? (
        <p className="ok" role="status">링크를 이메일로 보냈습니다.</p>
      ) : (
        <Button
          variant="primary"
          busy={state === "busy"}
          onClick={async () => {
            setState("busy");
            await call("requestClaimLinks", { draftId }).catch(() => undefined);
            setState("sent");
          }}
        >
          디파짓 완료 링크를 이메일로 다시 받기
        </Button>
      )}
    </Notice>
  );
}
