// [모든 기기 로그아웃] for an account (9.10.2 A, D6; 1.26): admin from the account row menu (not the own account),
// chair from the 부장 결재 위임 screen (its committee's dept leader accounts). A reason (5+ characters) and the
// 5-minute re-auth at prepare; execute is bound to that request record. expectAuthUid is the target's linked login
// uid the screen received when it loaded the account (adminListAccounts / adminGetAccount / getCommitteeDepartments);
// after target_changed the dialog asks the screen to load it again.
import { useState } from "react";
import { ApiError } from "../../lib/api";
import { useSession } from "../../lib/session";
import { rememberHooks } from "../../lib/remember/device";
import { adminEndAllScope, runAdminEndAll, unresolvedEndAll } from "../../lib/remember/endAll";
import { REFUSAL_CODES, RM } from "../../lib/remember/messages";
import { Notice } from "../../ui";
import { ErrorLine, Modal, isCancelled, useReauth } from "./components";
import { messageOf } from "./flows";

const isRefusal = (e: unknown) => e instanceof ApiError && REFUSAL_CODES.has(e.reason);

export function EndSessionsModal({ accountId, label, authUid, reloadTarget, onClose, onDone }: {
  accountId: string;
  label: string;
  /** The target's linked login uid from the screen's load (null: no login linked). */
  authUid: string | null;
  /** Load the account again and return its linked login uid now (after target_changed / an unconfirmed result). */
  reloadTarget: () => Promise<string | null>;
  onClose: () => void;
  onDone: () => void;
}) {
  const { rememberCtx } = useSession();
  const { run, dialog } = useReauth();
  const [uid, setUid] = useState<string | null | undefined>(authUid);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  // G: a request without a final answer keeps its id for this target (per accountId + login uid) even when the
  // dialog closes; reopening shows "처리 결과를 확인하는 중…" and the next press resends the same id.
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error" | "success" } | null>(() =>
    authUid && unresolvedEndAll(adminEndAllScope(accountId, authUid)) ? { text: RM.allChecking, tone: "info" } : null);
  const [err, setErr] = useState<string | null>(null);

  async function loadTarget() {
    setUid(undefined);
    try {
      setUid(await reloadTarget());
    } catch (e) {
      setErr(messageOf(e));
      setUid(null);
    }
  }

  async function submit() {
    if (!uid) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await runAdminEndAll({
        // fresh: false -> the kept id of this target is resent; a final answer already dropped it (new id).
        accountId, expectAuthUid: uid, reason: reason.trim(), fresh: false, isRefusal, withReauth: run,
        onChecking: () => setMsg({ text: RM.allChecking, tone: "info" }),
      });
      switch (r.kind) {
        case "done":
          setMsg({ text: RM.allDoneAdmin, tone: "success" });
          onDone();
          return;
        case "target_changed":
          setMsg({ text: RM.targetChanged, tone: "error" });
          await loadTarget();
          onDone();
          return;
        case "final_unknown":
          setMsg({ text: RM.allFinalUnknown, tone: "error" });
          await loadTarget();
          onDone();
          return;
        case "unknown":
          setMsg({ text: RM.allChecking, tone: "info" });
          return;
        case "refused": {
          const ctx = rememberCtx();
          if (ctx) rememberHooks.onRefusal(r.error, ctx);
          return;
        }
        default:
          setMsg({ text: RM.allFailed, tone: "error" });
      }
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const done = msg?.text === RM.allDoneAdmin;
  return (
    <Modal title="모든 기기 로그아웃" onClose={busy ? undefined : onClose} busy={busy} destructive>
      {dialog}
      <p>{label} 계정의 모든 기기에서 로그인을 끝냅니다(기억한 기기 포함). 비밀번호는 바뀌지 않습니다. 휴대폰을 잃었거나 담당자가 비공식적으로 바뀌었을 때 씁니다.</p>
      {uid === undefined && <p className="muted">불러오는 중…</p>}
      {uid === null && <Notice tone="info">이 계정에는 연결된 로그인이 없습니다.</Notice>}
      {msg && <Notice tone={msg.tone} live loading={busy && msg.text === RM.allChecking}>{msg.text}</Notice>}
      {!done && (
        <div className="ui-field">
          <label htmlFor="end-sessions-reason">사유 (5자 이상, 기록에 남습니다)</label>
          <textarea id="end-sessions-reason" rows={3} maxLength={200} disabled={busy} value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
      )}
      <ErrorLine msg={err} />
      <div className="row">
        {!done && (
          <button className="btn danger" disabled={busy || !uid || reason.trim().length < 5} onClick={() => void submit()}>
            {msg?.text === RM.allChecking ? "다시 시도" : "로그아웃"}
          </button>
        )}
        <button className="btn" disabled={busy} onClick={onClose}>{done ? "닫기" : "취소"}</button>
      </div>
    </Modal>
  );
}
