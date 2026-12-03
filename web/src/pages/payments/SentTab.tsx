// 디파짓 대기 목록 (수표 단위, 경과일, 안내 횟수), 대리 디파짓 완료, 수표 무효, 무효 수표 실물 상태 기록 (design 8.2).
import { useEffect, useState } from "react";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { Modal } from "./Modal";
import { PHYSICAL_TEXT, type PaymentRow } from "./types";
import { Notice, Skeleton } from "../../ui";

type Action = { kind: "deposit" | "void" | "physical"; p: PaymentRow } | null;

const fmtDate = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString("ko-KR") : "");

export function SentTab({ reloadKey }: { reloadKey: number }) {
  const [rows, setRows] = useState<PaymentRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<Action>(null);

  async function load() {
    setError(null);
    try {
      const r = await call<{ payments: PaymentRow[] }>("listPayments", {});
      setRows(r.payments);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "목록을 불러오지 못했습니다.");
    }
  }
  useEffect(() => void load(), [reloadKey]);

  if (error) return <Notice tone="error">{error}</Notice>;
  if (!rows) return <Skeleton rows={3} variant="row" />;
  const sent = rows.filter((r) => r.status === "sent").sort((a, b) => a.sentOn.localeCompare(b.sentOn));
  const voidPending = rows.filter((r) => r.status === "void" && r.void?.physicalStatus === "pending");
  const history = rows.filter((r) => r.status !== "sent");

  return (
    <div className="stack">
      <div className="row">
        <h2 className="spacer">디파짓 대기 ({sent.length}장)</h2>
        <button className="btn ghost" onClick={() => void load()}>새로 고침</button>
      </div>
      {sent.length === 0 && <p className="muted">디파짓을 기다리는 수표가 없습니다.</p>}
      {sent.map((p) => (
        <div key={p.paymentId} className="card">
          <div className="row">
            <strong className="spacer">
              수표 {p.checkNumber} · {p.payeeNameEn}
            </strong>
            <strong>{formatCents(p.totalCents)}</strong>
          </div>
          <div className="muted">
            청구 {p.claimNos.join(", ")} · {p.delivery === "mail" ? `우편: ${p.address}` : "교회에서 수령"}
          </div>
          <div className="row" style={{ marginTop: "0.25rem" }}>
            <span>발송 {p.sentOn} ({p.daysSinceSent}일 지남)</span>
            <span className="badge">안내 {p.remindersSent}회</span>
            {p.nextReminderOn && <span className="muted">다음 안내 {p.nextReminderOn}</span>}
            {p.overdue ? (
              <span className="badge danger">30일 넘음 · 새 청구 차단 중</span>
            ) : (
              <span className="muted">{p.blocksNewClaimsFrom}부터 새 청구 차단</span>
            )}
          </div>
          <div className="row" style={{ marginTop: "0.5rem" }}>
            <button className="btn" onClick={() => setAction({ kind: "deposit", p })}>대리 디파짓 완료</button>
            <button className="btn danger-text" onClick={() => setAction({ kind: "void", p })}>수표 무효</button>
          </div>
        </div>
      ))}

      {voidPending.length > 0 && (
        <>
          <h2 className="pay-section-title">회수·지급 중지 확인이 필요한 무효 수표</h2>
          <p className="muted">확인이 기록되기 전에는 이 수표에 묶였던 청구로 새 수표를 보낼 수 없습니다.</p>
          {voidPending.map((p) => (
            <div key={p.paymentId} className="card">
              <div className="row">
                <strong className="spacer">수표 {p.checkNumber} · {p.payeeNameEn}</strong>
                <span>{formatCents(p.totalCents)}</span>
              </div>
              <div className="muted">무효 사유: {p.void?.reason} · 청구 {p.claimNos.join(", ")}</div>
              <button className="btn primary" style={{ marginTop: "0.5rem" }} onClick={() => setAction({ kind: "physical", p })}>
                회수·지급 중지 확인 기록
              </button>
            </div>
          ))}
        </>
      )}

      <h2 className="pay-section-title">최근 기록 (90일)</h2>
      <div className="ui-table-scroll table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>수표</th><th>수취인</th><th className="num">금액</th><th>발송일</th><th>상태</th>
            </tr>
          </thead>
          <tbody>
            {history.map((p) => (
              <tr key={p.paymentId}>
                <td>{p.checkNumber}</td>
                <td>{p.payeeNameEn}<div className="muted">{p.claimNos.join(", ")}</div></td>
                <td className="num">{formatCents(p.totalCents)}</td>
                <td>{p.sentOn}</td>
                <td>
                  {p.status === "deposited" && p.deposited && (
                    <>
                      <span className="badge ok">디파짓 완료</span>{" "}
                      <span className="muted">
                        {fmtDate(p.deposited.at)} {p.deposited.by === "claimant" ? "청구자" : `재정부 ${p.deposited.byName ?? ""} (${p.deposited.memo ?? ""})`}
                      </span>
                    </>
                  )}
                  {p.status === "void" && p.void && (
                    <>
                      <span className="badge danger">무효</span>{" "}
                      <span className="muted">{p.void.reason} · {PHYSICAL_TEXT[p.void.physicalStatus]}</span>
                    </>
                  )}
                </td>
              </tr>
            ))}
            {history.length === 0 && (
              <tr><td colSpan={5} className="muted">기록이 없습니다.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {action && (
        <ActionDialog
          action={action}
          onClose={() => setAction(null)}
          onDone={() => {
            setAction(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function ActionDialog({ action, onClose, onDone }: { action: NonNullable<Action>; onClose: () => void; onDone: () => void }) {
  const { kind, p } = action;
  const [text, setText] = useState("");
  const [physical, setPhysical] = useState<string>(kind === "physical" ? "recovered" : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const title = kind === "deposit" ? "대리 디파짓 완료" : kind === "void" ? "수표 무효" : "회수·지급 중지 확인 기록";
  const ready = kind === "physical" ? !!physical : text.trim().length >= 5 && (kind === "deposit" || !!physical);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (kind === "deposit") await call("financeConfirmDeposit", { paymentId: p.paymentId, memo: text });
      else if (kind === "void") await call("voidPayment", { paymentId: p.paymentId, reason: text, physicalStatus: physical });
      else await call("recordVoidPhysicalStatus", { paymentId: p.paymentId, physicalStatus: physical, memo: text.trim() || undefined });
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "처리하지 못했습니다.");
      setBusy(false);
    }
  }

  return (
    <Modal title={title} onClose={onClose}>
      <p>
        수표 <strong>{p.checkNumber}</strong> · {p.payeeNameEn} · {formatCents(p.totalCents)}
        <br />
        <span className="muted">청구 {p.claimNos.join(", ")}</span>
      </p>
      {kind === "deposit" && (
        <>
          <p className="warn">은행 내역에서 이 수표가 실제로 결제된 것을 확인한 경우에만 처리해 주세요.</p>
          <div className="field">
            <label htmlFor="memo">은행 결제 확인 메모 (필수)</label>
            <input id="memo" maxLength={200} placeholder="예: 12/15 은행 결제 확인" value={text} onChange={(e) => setText(e.target.value)} />
          </div>
        </>
      )}
      {kind === "void" && (
        <>
          <p>
            묶인 청구는 모두 수표 발송 대기로 돌아가고, 안내 메일과 새 청구 차단이 멈춥니다. 이 수표 번호는 다시 쓸 수 없습니다.
          </p>
          <div className="field">
            <label htmlFor="reason">무효 사유 (필수, 5자 이상)</label>
            <input id="reason" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
          </div>
        </>
      )}
      {(kind === "void" || kind === "physical") && (
        <fieldset className="field" style={{ border: "none", padding: 0 }}>
          <label>실물 상태</label>
          {(kind === "void" ? ["recovered", "stop_payment_confirmed", "pending"] : ["recovered", "stop_payment_confirmed"]).map((v) => (
            <label key={v} className="row" style={{ fontWeight: 400 }}>
              <input type="radio" name="physical" value={v} checked={physical === v} onChange={() => setPhysical(v)} />
              {PHYSICAL_TEXT[v]}
            </label>
          ))}
          {physical === "pending" && (
            <span className="hint">회수나 지급 중지가 확인될 때까지 이 청구들로 새 수표를 보낼 수 없습니다.</span>
          )}
        </fieldset>
      )}
      {kind === "physical" && (
        <div className="field">
          <label htmlFor="pmemo">메모 (선택)</label>
          <input id="pmemo" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
        </div>
      )}
      {error && <Notice tone="error" live>{error}</Notice>}
      <div className="row">
        <span className="spacer" />
        <button className="btn" onClick={onClose} disabled={busy}>닫기</button>
        <button className={kind === "void" ? "btn danger" : "btn primary"} disabled={busy || !ready} onClick={() => void submit()}>
          {busy ? "처리 중…" : title}
        </button>
      </div>
    </Modal>
  );
}
