// 입금 대기 목록 (수표 단위, 경과일, 안내 횟수), 대리 입금 완료, 수표 무효, 무효 수표 실물 상태 기록 (design 8.2).
import { useRef, useState } from "react";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { PHYSICAL_TEXT, type PaymentRow } from "./types";
import { Button, Notice, Sheet, Skeleton } from "../../ui";
import { paymentOutcomeUnknown, usePaymentList } from "./usePaymentList";

type Action = { kind: "deposit" | "void" | "physical"; p: PaymentRow } | null;

const fmtDate = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString("ko-KR") : "");

export function SentTab({ reloadKey, onWorking, onPaymentChanged }: {
  reloadKey: number;
  onWorking: (working: boolean) => void;
  onPaymentChanged: () => void;
}) {
  const { rows, error, loading, load } = usePaymentList<"payments", PaymentRow>("listPayments", "payments", reloadKey);
  const [action, setAction] = useState<Action>(null);
  const [flash, setFlash] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const stale = loading || !!error;
  const displayed = rows ?? [];
  const sent = displayed.filter((r) => r.status === "sent").sort((a, b) => a.sentOn.localeCompare(b.sentOn));
  const voidPending = displayed.filter((r) => r.status === "void" && r.void?.physicalStatus === "pending");
  const history = displayed.filter((r) => r.status !== "sent");

  return (
    <div className="stack">
      <div className="row">
        <h2 ref={heading} tabIndex={-1} className="spacer">입금 대기{rows && ` (${sent.length}장)`}</h2>
        <Button variant="text" disabled={loading} onClick={() => void load()}>새로 고침</Button>
      </div>
      {error && <Notice tone="error" live>
        {rows ? "최신 수표 목록을 가져오지 못했습니다. 처리 전에 다시 확인해 주세요." : error}{" "}
        <Button variant="text" onClick={() => void load()}>다시 시도</Button>
      </Notice>}
      {loading && (rows ? <p role="status">최신 수표 목록을 확인하는 중입니다.</p> : <Skeleton rows={3} variant="row" />)}
      {flash && <Notice tone="success" live>{flash}</Notice>}
      {rows && sent.length === 0 && <p className="muted">입금을 기다리는 수표가 없습니다.</p>}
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
            <button className="btn" disabled={stale} onClick={() => setAction({ kind: "deposit", p })}>대리 입금 완료</button>
            <button className="btn danger-text" disabled={stale} onClick={() => setAction({ kind: "void", p })}>수표 무효</button>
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
              <button className="btn primary" style={{ marginTop: "0.5rem" }} disabled={stale} onClick={() => setAction({ kind: "physical", p })}>
                회수·지급 중지 확인 기록
              </button>
            </div>
          ))}
        </>
      )}

      {rows && <>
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
                      <span className="badge ok">입금 완료</span>{" "}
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
      </>}

      {action && (
        <ActionDialog
          action={action}
          stale={stale}
          onWorking={onWorking}
          reload={load}
          fallbackFocus={() => heading.current}
          onClose={() => setAction(null)}
          onDone={(message) => {
            setAction(null);
            setFlash(message);
            onPaymentChanged();
            void load();
          }}
        />
      )}
    </div>
  );
}

function ActionDialog({ action, onClose, onDone, onWorking, reload, stale, fallbackFocus }: {
  action: NonNullable<Action>;
  onClose: () => void;
  onDone: (message: string) => void;
  onWorking: (working: boolean) => void;
  reload: () => Promise<PaymentRow[] | null>;
  stale: boolean;
  fallbackFocus: () => HTMLElement | null;
}) {
  const { kind, p } = action;
  const [text, setText] = useState("");
  const [physical, setPhysical] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  const title = kind === "deposit" ? "대리 입금 완료" : kind === "void" ? "수표 무효" : "회수·지급 중지 확인 기록";
  const ready = kind === "physical" ? !!physical : text.trim().length >= 5 && (kind === "deposit" || !!physical);

  function start() {
    running.current = true;
    setBusy(true);
    onWorking(true);
    setError(null);
  }

  function end() {
    running.current = false;
    setBusy(false);
    onWorking(false);
  }

  async function submit() {
    if (running.current || stale || uncertain || changed || !ready) return;
    start();
    try {
      if (kind === "deposit") await call("financeConfirmDeposit", { paymentId: p.paymentId, memo: text });
      else if (kind === "void") await call("voidPayment", { paymentId: p.paymentId, reason: text, physicalStatus: physical });
      else await call("recordVoidPhysicalStatus", { paymentId: p.paymentId, physicalStatus: physical, memo: text.trim() || undefined });
      onDone(`수표 ${p.checkNumber}번의 ‘${title}’ 처리를 마쳤습니다.`);
    } catch (e) {
      if (paymentOutcomeUnknown(e) || (e instanceof ApiError && ["payment_not_sent", "payment_not_void", "payment_mismatch", "physical_status_already_recorded", "payment_not_found"].includes(e.reason))) {
        setUncertain(true);
        setError("처리 결과 또는 현재 수표 상태를 확인해야 합니다. 다시 확인해 주세요.");
      } else {
        setError(e instanceof ApiError ? e.message : "처리하지 못했습니다.");
      }
    } finally {
      end();
    }
  }

  async function checkResult() {
    if (running.current) return;
    start();
    try {
      const current = (await reload())?.find((row) => row.paymentId === p.paymentId);
      if (!current) {
        setError("최신 목록에서 이 수표의 처리 결과를 확인하지 못했습니다. 입력한 작업을 다시 보내기 전에 수표 기록을 확인해 주세요.");
        return;
      }
      const complete = kind === "deposit" ? current.status === "deposited"
        : kind === "void" ? current.status === "void"
          : current.status === "void" && current.void?.physicalStatus === physical;
      if (complete) {
        onDone(`최신 기록에서 수표 ${p.checkNumber}번의 ‘${title}’ 상태를 확인했습니다.`);
        return;
      }
      const eligible = kind === "physical" ? current.status === "void" && current.void?.physicalStatus === "pending" : current.status === "sent";
      if (eligible) {
        setUncertain(false);
        setError("최신 기록에 이 작업이 아직 표시되지 않습니다. 확인 후 다시 처리할 수 있습니다.");
      } else {
        setChanged(true);
        setUncertain(false);
        setError("이 수표는 상태가 바뀌어 이 작업을 처리할 수 없습니다. 최신 목록을 확인해 주세요.");
      }
    } finally {
      end();
    }
  }

  return (
    <Sheet open title={title} onCancel={onClose} busy={busy} destructive={kind === "void"} fallbackFocus={fallbackFocus}
      initialFocusId="payment-action-close" footer={
        <div className="ui-sheet-actions">
          <Button id="payment-action-close" variant="secondary" onClick={onClose} disabled={busy}>닫기</Button>
          {uncertain ? <Button variant="primary" onClick={() => void checkResult()} busy={busy}>처리 결과 다시 확인</Button>
            : <Button variant={kind === "void" ? "danger-solid" : "primary"} onClick={() => void submit()}
              busy={busy} disabled={stale || changed || !ready}>{title}</Button>}
        </div>
      }>
      <fieldset disabled={busy || uncertain || changed || stale} className="pay-action-fields">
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
          <legend>실물 상태</legend>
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
      </fieldset>
      {error && <Notice tone={uncertain ? "warn" : "error"} live>{error}</Notice>}
    </Sheet>
  );
}
