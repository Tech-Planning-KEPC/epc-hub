// New-claim block notice (design.md 6.4 새 청구가 막히는 경우의 화면, 6.7): a warning box with one action.
import { useState } from "react";
import { call } from "../../../lib/api";
import { Button, Notice } from "../../../ui";
import { useT } from "../../../i18n";

export function BlockedNotice({ draftId }: { draftId: string }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "busy" | "sent">("idle");
  return (
    <Notice tone="warn" title={t("blk.title")} className="claimant-notice" live>
      <p>{t("blk.body")}</p>
      {state === "sent" ? (
        <p className="ok" role="status">{t("blk.sent")}</p>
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
          {t("blk.resend")}
        </Button>
      )}
    </Notice>
  );
}
