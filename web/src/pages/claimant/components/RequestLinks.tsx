// [이메일로 링크 받기] (design 8.1 내 청구 목록, 10.3 requestClaimLinks): the server mails fresh links for what can
// be done now. The screen always shows the same text.
// - With `draftId` (내 청구 목록: the lookup draft whose email is already verified): one small text link, no new code.
// - Without: a lookup draft is made on demand and the email is verified by code first (mail-link screens).
//   `title` shows it as its own section (e.g. "새 링크 받기" on edit/cancel screens); otherwise a small text link.
import { useEffect, useRef, useState } from "react";
import { ApiError, call } from "../lib/api";
import { Button, Notice, Section } from "../../../ui";
import { ensureAnonymous, newPrepareRequestId } from "../lib/anon";
import { EmailVerify } from "./EmailVerify";
import { useT } from "../../../i18n";
import "../view.css";

export function RequestLinks({ title, draftId: givenDraft, onLookupReplaced }: {
  title?: string; draftId?: string | null; onLookupReplaced?: () => void;
}) {
  const t = useT();
  const SENT_TEXT = t("links.sent");
  const LINK_TEXT = t("links.get");
  const [open, setOpen] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  function restartLookup() {
    if (onLookupReplaced) onLookupReplaced();
    else {
      setDraftId(null);
      setErr(t("view.expired"));
      setOpen(false);
    }
  }

  async function send(id: string) {
    setBusy(true);
    setErr(null);
    try {
      await call("requestClaimLinks", { draftId: id });
    } catch (error) {
      if (alive.current && error instanceof ApiError && error.reason === "draft_replaced") {
        setBusy(false);
        restartLookup();
        return;
      }
      /* same text either way (no hint about whether claims exist) */
    }
    if (!alive.current) return;
    setBusy(false);
    setSent(true);
  }

  async function start() {
    setOpen(true);
    setErr(null);
    try {
      await ensureAnonymous();
      const r = await call<{ draftId: string }>("createDraft", { kind: "lookup", prepareRequestId: newPrepareRequestId() });
      if (alive.current) setDraftId(r.draftId);
    } catch {
      if (alive.current) setErr(t("c.cantStart"));
    }
  }

  if (sent) return <Notice tone="success" live className="links-sent">{SENT_TEXT}</Notice>;

  if (givenDraft) {
    return (
      <div className="view-small-links">
        <Button variant="text" className="view-small-link" busy={busy} onClick={() => void send(givenDraft)}>{LINK_TEXT}</Button>
      </div>
    );
  }

  const body = (
    <>
      {!open && (
        <Button variant={title ? "secondary" : "text"} className={title ? undefined : "view-small-link"} onClick={() => void start()}>
          {LINK_TEXT}
        </Button>
      )}
      {err && <Notice tone="error" live>{err}</Notice>}
      {draftId && <EmailVerify mode="lookup" publicDevice={false} draftId={draftId} onLookupReplaced={restartLookup} onVerified={() => void send(draftId)} />}
    </>
  );
  if (title) return <Section title={title}>{body}</Section>;
  return <div className="view-small-links">{body}</div>;
}
