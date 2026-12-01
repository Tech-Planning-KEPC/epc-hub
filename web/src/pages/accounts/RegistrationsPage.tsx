// /app/registrations: 등록 승인함 (위원장: 자기 위원회 부장 계정, 관리자: 그 외와 넘어온 건). 9.5, 9.7.
import { useEffect, useState } from "react";
import { call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { StaffLayout } from "../../components/StaffLayout";
import { ErrorLine, Modal, isCancelled, useReauth } from "./components";
import { ACCOUNT_TYPE_TEXT, fmtTime, messageOf } from "./flows";

interface RequestItem {
  requestId: string;
  kind: "registration" | "password_reset";
  source: string;
  accountId: string;
  label: string;
  accountType: string;
  status: "pending" | "approved";
  applicant: { name: string; phone: string; emails: string[]; loginEmail?: string | null } | null;
  createdAt: number | null;
  linkSentAt: number | null;
  deliveryEmail: string | null;
  escalated: boolean;
  approverType: "chair" | "admin";
  canDecide: boolean;
  accountEmails: { emailId: string; email: string }[];
}

const METHODS = ["대면으로 확인", "교회에 등록된 연락처로 전화", "당회·위원회에서 확인"];

function MethodPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [other, setOther] = useState(false);
  return (
    <div className="field">
      <label>본인 확인 방법</label>
      <select
        value={other ? "__other" : value}
        onChange={(e) => {
          if (e.target.value === "__other") {
            setOther(true);
            onChange("");
          } else {
            setOther(false);
            onChange(e.target.value);
          }
        }}
      >
        <option value="">골라 주세요</option>
        {METHODS.map((m) => (
          <option key={m}>{m}</option>
        ))}
        <option value="__other">기타 (직접 입력)</option>
      </select>
      {other && <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="확인한 방법" maxLength={100} />}
      <span className="hint">신청서에 적힌 연락처만으로 확인하지 마세요. 교회가 이미 알고 있는 연락처나 대면으로 확인합니다.</span>
    </div>
  );
}

function RequestCard({ r, isAdmin, onChanged }: { r: RequestItem; isAdmin: boolean; onChanged: (doneMsg: string) => void }) {
  const { run, dialog } = useReauth();
  const [method, setMethod] = useState("");
  const [email, setEmail] = useState(r.kind === "registration" ? r.applicant?.emails[0] ?? "" : r.accountEmails[0]?.emailId ?? "");
  const [recovery, setRecovery] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setErr(null);
    try {
      await run(fn);
      setMsg(ok);
      setRejecting(false);
      // The list reloads and this card may remount (its key includes the status), so the page keeps the message too.
      onChanged(ok);
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const approve = () =>
    r.kind === "registration"
      ? act(() => call("decideRegistration", { requestId: r.requestId, decision: "approve", method, deliveryEmail: email }), "승인했습니다. 등록 완료 링크를 보냈습니다.")
      : act(
          () =>
            call("decidePasswordReset", {
              requestId: r.requestId,
              decision: "approve",
              method,
              ...(r.accountEmails.length ? { emailId: email } : { recoveryEmail: recovery }),
            }),
          r.accountEmails.length ? "승인했습니다. 재설정 링크를 보냈습니다." : "복구용 주소로 확인 코드를 보냈습니다.",
        );
  const reject = () =>
    act(
      () => call(r.kind === "registration" ? "decideRegistration" : "decidePasswordReset", { requestId: r.requestId, decision: "reject", reason }),
      "반려했습니다.",
    );

  const kindText = r.kind === "registration" ? (r.source === "reactivation" ? "정지 해제 등록" : "담당자 등록 신청") : "비밀번호 재설정 요청";
  return (
    <div className="card">
      {dialog}
      <div className="row">
        <span className="badge">{kindText}</span>
        {r.status === "approved" && <span className="badge ok">승인됨 · 등록 대기</span>}
        {r.escalated && <span className="badge warn">관리자에게 넘어옴</span>}
        <span className="spacer" />
        <span className="muted">{fmtTime(r.createdAt)}</span>
      </div>
      <h3>
        {r.label} <span className="muted">({ACCOUNT_TYPE_TEXT[r.accountType]} · {r.accountId})</span>
      </h3>
      {r.applicant && (
        <dl className="kv">
          <dt>신청 이름</dt>
          <dd>{r.applicant.name}</dd>
          <dt>연락처</dt>
          <dd>{r.applicant.phone}</dd>
          <dt>확인된 이메일</dt>
          <dd>{r.applicant.emails.map((x) => (x === r.applicant?.loginEmail ? `${x} (로그인 메일)` : x)).join(", ")}</dd>
        </dl>
      )}
      {msg && <p className="ok">{msg}</p>}
      {!r.canDecide && !msg && <p className="muted">{r.approverType === "chair" ? "위원장이 처리할 신청입니다 (3일이 지나면 관리자도 처리할 수 있습니다)." : "관리자가 처리할 신청입니다."}</p>}
      {r.canDecide && !msg && r.status === "pending" && (
        <div className="stack" style={{ marginTop: "0.75rem" }}>
          <MethodPicker value={method} onChange={setMethod} />
          {r.kind === "registration" ? (
            <div className="field">
              <label>등록 완료 링크를 보낼 주소 (본인에게 직접 확인한 주소)</label>
              <select value={email} onChange={(e) => setEmail(e.target.value)}>
                {r.applicant?.emails.map((x) => (
                  <option key={x} value={x}>
                    {x === r.applicant?.loginEmail ? `${x} (로그인 메일)` : x}
                  </option>
                ))}
              </select>
            </div>
          ) : r.accountEmails.length ? (
            <div className="field">
              <label>재설정 링크를 보낼 알림 이메일</label>
              <select value={email} onChange={(e) => setEmail(e.target.value)}>
                {r.accountEmails.map((x) => (
                  <option key={x.emailId} value={x.emailId}>
                    {x.email}
                  </option>
                ))}
              </select>
            </div>
          ) : isAdmin ? (
            <div className="field">
              <label>복구용 주소 (확인된 알림 이메일이 없음)</label>
              <input type="email" value={recovery} onChange={(e) => setRecovery(e.target.value)} placeholder="담당자에게 직접 확인한 주소" />
              <span className="hint">이 주소로 6자리 코드가 먼저 가고, 담당자가 [비밀번호를 잊었어요] 화면에 코드를 넣으면 링크가 갑니다.</span>
            </div>
          ) : (
            <p className="warn">이 계정에는 확인된 알림 이메일이 없습니다. 관리자에게 처리를 부탁해 주세요.</p>
          )}
          <ErrorLine msg={err} />
          {!rejecting ? (
            <div className="row">
              <button className="btn primary" disabled={busy || method.trim().length < 2 || (r.kind === "password_reset" && !r.accountEmails.length && !recovery)} onClick={() => void approve()}>
                승인
              </button>
              <button className="btn danger" disabled={busy} onClick={() => setRejecting(true)}>
                반려
              </button>
            </div>
          ) : null}
        </div>
      )}
      {r.canDecide && !msg && r.status === "approved" && r.kind === "registration" && (
        <div className="stack" style={{ marginTop: "0.75rem" }}>
          <p className="muted">
            {r.deliveryEmail}로 링크를 보냈습니다 ({fmtTime(r.linkSentAt)}). 링크는 72시간 유효합니다.
          </p>
          <ErrorLine msg={err} />
          <div className="row">
            <button className="btn" disabled={busy} onClick={() => void act(() => call("resendRegistrationLink", { requestId: r.requestId }), "새 링크를 보냈습니다. 이전 링크는 쓸 수 없습니다.")}>
              링크 다시 보내기
            </button>
          </div>
        </div>
      )}
      {rejecting && (
        <Modal title="반려" onClose={() => setRejecting(false)}>
          <div className="field">
            <label htmlFor={`rej-${r.requestId}`}>반려 사유 (5자 이상)</label>
            <textarea id={`rej-${r.requestId}`} rows={3} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <ErrorLine msg={err} />
          <div className="row">
            <button className="btn danger" disabled={busy || reason.trim().length < 5} onClick={() => void reject()}>
              반려하기
            </button>
            <button className="btn" onClick={() => setRejecting(false)}>
              취소
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

export function RegistrationsPage() {
  const { account } = useSession();
  const [items, setItems] = useState<RequestItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const load = () =>
    call<{ requests: RequestItem[] }>("listRegistrationRequests")
      .then((r) => setItems(r.requests))
      .catch((e) => setErr(messageOf(e)));
  useEffect(() => {
    void load();
  }, []);
  return (
    <StaffLayout allow={["chair", "admin"]}>
      <main className="page narrow">
        <div className="row">
          <h1 style={{ margin: 0 }}>등록 승인</h1>
          <span className="spacer" />
          <button className="btn ghost" onClick={() => void load()}>새로 고침</button>
        </div>
        <p className="muted">신청한 사람이 실제로 선출된 담당자인지 교회가 알고 있는 연락처나 대면으로 확인한 뒤 승인해 주세요.</p>
        <ErrorLine msg={err} />
        {done && (
          <p className="card ok" role="status">
            {done}
          </p>
        )}
        {items === null ? <p>불러오는 중…</p> : items.length === 0 ? <p className="card">처리할 신청이 없습니다.</p> : null}
        {items?.map((r) => (
          <RequestCard key={`${r.requestId}-${r.status}`} r={r} isAdmin={account?.accountType === "admin"} onChanged={(m) => {
              setDone(m);
              void load();
            }} />
        ))}
      </main>
    </StaffLayout>
  );
}
