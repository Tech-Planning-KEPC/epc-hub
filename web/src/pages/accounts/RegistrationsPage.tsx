// /app/registrations: 등록 승인함 (위원장: 자기 위원회 부장 계정, 관리자: 그 외와 넘어온 건).
// 9.14.4 3) new registrations (two-address checks, approval generation), 9.12 reactivation, 9.7 password reset requests,
// and 9.14.9 release requests (초기화 요청).
import { useEffect, useState } from "react";
import { formatUsPhone } from "@shared/phone";
import { call } from "../../lib/api";
import { useSession } from "../../lib/session";
import { StaffLayout } from "../../components/StaffLayout";
import { Button, Field, FormGrid, Notice, Stack } from "../../ui";
import { ErrorLine, Modal, isCancelled, useReauth } from "./components";
import { ACCOUNT_TYPE_TEXT, fmtTime, messageOf } from "./flows";

interface RequestItem {
  requestId: string;
  kind: "registration" | "password_reset";
  source: string;
  isNew: boolean;
  accountId: string;
  label: string;
  accountType: string;
  status: "pending" | "approved";
  applicant: { name: string; phone: string; emails: string[]; loginEmail?: string | null; memberNo?: string; personalEmail?: string } | null;
  createdAt: number | null;
  linkSentAt: number | null;
  deliveryEmail: string | null;
  escalated: boolean;
  approverType: "chair" | "admin";
  canDecide: boolean;
  accountEmails: { emailId: string; email: string }[];
  accountEmail: string | null;
  personalEmail: string | null;
  accountEmailCheck: { ok: boolean; how: string } | null;
  approvalGen: number;
  pendingUntil: number | null;
  approvedAt: number | null;
  completeBy: number | null;
  personalEmailMethod: string | null;
}

interface ReleaseItem {
  requestId: string;
  targetAccountId: string;
  targetLabel: string;
  targetAccountType: string;
  targetStatus: string | null;
  conflictKind: "primary" | "alias";
  conflictState: "active" | "pending";
  forAccountId: string;
  forLabel: string;
  source: "registration" | "alias_change";
  applicant: { name: string; memberNo: string; phone: string } | null;
  email: string | null;
  createdAt: number | null;
  expiresAt: number | null;
  approverType: "chair" | "admin";
  canDecide: boolean;
}

/** How the personal email / the current holder was confirmed (server codes, 9.14.10 B). */
const CHECK_METHODS: { value: string; text: string }[] = [
  { value: "in_person", text: "대면으로 확인" },
  { value: "church_phone", text: "교회에 등록된 연락처로 전화" },
  { value: "other", text: "기타 (직접 적기)" },
];
const METHOD_TEXT: Record<string, string> = Object.fromEntries(CHECK_METHODS.map((m) => [m.value, m.text]));

/** Free-text method for reactivation and password reset requests (9.5, 9.7). */
const LEGACY_METHODS = ["대면으로 확인", "교회에 등록된 연락처로 전화", "당회·위원회에서 확인"];

const ACCOUNT_CHECK_TEXT: Record<string, string> = {
  dev_open: "개발 서버: 인계 확인 없이 승인할 수 있습니다",
  "handover:org_mailbox": "메일함 인계 확인됨 (기관 메일함)",
  "handover:personal": "메일함 인계 확인됨 (개인 메일함)",
  temporary_login_id: "임시 로그인 아이디입니다. 관리자가 실제 주소로 바꾸고 인계를 확인해야 승인할 수 있습니다",
  handover_missing: "메일함 인계 확인이 없습니다. 관리자가 [계정 관리]에서 확인해야 승인할 수 있습니다",
  registration_stopped: "등록이 멈춰 있습니다 (등록 정책 없음)",
};

function MethodSelect({ value, note, onChange, onNote, label }: { value: string; note: string; onChange: (v: string) => void; onNote: (v: string) => void; label: string }) {
  return (
    <FormGrid>
      <Field label={label} hint="신청서에 적힌 연락처만으로 확인하지 마세요. 교회가 이미 알고 있는 연락처나 대면으로 확인합니다.">
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">골라 주세요</option>
          {CHECK_METHODS.map((m) => (
            <option key={m.value} value={m.value}>
              {m.text}
            </option>
          ))}
        </select>
      </Field>
      {value === "other" && (
        <Field label="확인한 방법">
          <input value={note} onChange={(e) => onNote(e.target.value)} maxLength={100} />
        </Field>
      )}
    </FormGrid>
  );
}

function LegacyMethodPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [other, setOther] = useState(false);
  return (
    <Field label="본인 확인 방법" hint="신청서에 적힌 연락처만으로 확인하지 마세요. 교회가 이미 알고 있는 연락처나 대면으로 확인합니다.">
      <div className="stack">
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
        {LEGACY_METHODS.map((m) => (
          <option key={m}>{m}</option>
        ))}
        <option value="__other">기타 (직접 입력)</option>
      </select>
      {other && <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="확인한 방법" maxLength={100} />}
      </div>
    </Field>
  );
}

/** Shared action runner: re-auth when needed, keep the message on the page after the list reloads. */
function useAct(onChanged: (msg: string) => void) {
  const { run, dialog } = useReauth();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setErr(null);
    try {
      await run(fn);
      onChanged(ok);
    } catch (e) {
      if (!isCancelled(e)) setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  return { act, busy, err, dialog };
}

function ReasonModal({ title, label, initial, busy, err, onSubmit, onClose }: { title: string; label: string; initial?: string; busy: boolean; err: string | null; onSubmit: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState(initial ?? "");
  return (
    <Modal title={title} onClose={onClose}>
      <Field label={label}>
        <textarea rows={3} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <ErrorLine msg={err} />
      <div className="row">
        <button className="btn danger" disabled={busy || reason.trim().length < 5} onClick={() => onSubmit(reason.trim())}>
          {title}
        </button>
        <button className="btn" onClick={onClose}>
          취소
        </button>
      </div>
    </Modal>
  );
}

function NewRegistrationCard({ r, onChanged }: { r: RequestItem; onChanged: (m: string) => void }) {
  const { act, busy, err, dialog } = useAct(onChanged);
  const [checked, setChecked] = useState(false);
  const [method, setMethod] = useState("");
  const [note, setNote] = useState("");
  const [rejecting, setRejecting] = useState<null | "reject" | "reject_reopen">(null);
  const a = r.applicant;
  const sameAddress = r.accountEmail === r.personalEmail;
  const accountOk = !!r.accountEmailCheck?.ok;
  const methodOk = !!method && (method !== "other" || note.trim().length >= 2);
  const decide = (data: Record<string, unknown>, ok: string) => act(() => call("decideRegistration", { requestId: r.requestId, ...data }), ok);

  return (
    <div className="card">
      {dialog}
      <div className="row">
        <span className="badge">담당자 등록 신청</span>
        {r.status === "approved" && <span className="badge ok">승인됨 · 등록 대기</span>}
        {r.escalated && <span className="badge warn">관리자에게 넘어옴</span>}
        <span className="spacer" />
        <span className="muted">{fmtTime(r.createdAt)}</span>
      </div>
      <h3>
        {r.label} <span className="muted">({ACCOUNT_TYPE_TEXT[r.accountType]} · {r.accountId})</span>
      </h3>
      {a && (
        <dl className="kv">
          <dt>이름</dt>
          <dd>{a.name}</dd>
          <dt>교인번호</dt>
          <dd>{a.memberNo ?? "-"}</dd>
          <dt>개인 전화</dt>
          <dd>{formatUsPhone(a.phone)}</dd>
        </dl>
      )}
      <Stack>
        <div>
          <strong>계정 이메일</strong> <code>{r.accountEmail}</code>
          <div className={accountOk ? "ok" : "warn"}>{ACCOUNT_CHECK_TEXT[r.accountEmailCheck?.how ?? ""] ?? r.accountEmailCheck?.how}</div>
        </div>
        <div>
          <strong>개인 이메일</strong> <code>{r.personalEmail}</code> <span className="badge ok">코드로 확인됨</span>
          {sameAddress && <div className="muted">계정 이메일과 같은 주소입니다. 링크는 한 통만 갑니다.</div>}
        </div>
        {r.status === "pending" && r.pendingUntil && <p className="muted">{fmtTime(r.pendingUntil)}까지 처리하지 않으면 신청이 무효가 됩니다.</p>}
        {r.status === "approved" && (
          <p className="muted">
            {fmtTime(r.approvedAt)}에 승인했습니다 ({METHOD_TEXT[r.personalEmailMethod ?? ""] ?? r.personalEmailMethod}). 두 주소로 링크(72시간)를 보냈습니다
            {r.linkSentAt && r.linkSentAt !== r.approvedAt ? ` · 마지막 발송 ${fmtTime(r.linkSentAt)}` : ""}. 등록 완료 기한: {fmtTime(r.completeBy)}.
          </p>
        )}
        {!r.canDecide && <p className="muted">{r.approverType === "chair" ? "위원장이 처리할 신청입니다 (3일이 지나면 관리자도 처리할 수 있습니다)." : "관리자가 처리할 신청입니다."}</p>}
        {r.canDecide && r.status === "pending" && (
          <>
            <label className="row">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> 개인 이메일 확인함 (이 주소가 실제 담당자의 주소인지 확인했습니다)
            </label>
            <MethodSelect label="개인 이메일을 확인한 방법" value={method} note={note} onChange={setMethod} onNote={setNote} />
            <ErrorLine msg={err} />
            <div className="row">
              <Button
                variant="primary"
                disabled={busy || !checked || !methodOk || !accountOk}
                onClick={() => void decide({ decision: "approve", method, methodNote: method === "other" ? note : undefined, personalEmailChecked: true }, "승인했습니다. 두 주소로 등록 완료 링크를 보냈습니다.")}
              >
                승인
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => setRejecting("reject")}>
                반려
              </Button>
              <Button variant="text" disabled={busy} onClick={() => setRejecting("reject_reopen")}>
                반려하고 다시 받기
              </Button>
            </div>
          </>
        )}
        {r.canDecide && r.status === "approved" && (
          <>
            <ErrorLine msg={err} />
            <div className="row">
              <Button disabled={busy} onClick={() => void decide({ decision: "resend" }, "새 링크를 보냈습니다. 이전 링크는 쓸 수 없습니다.")}>
                링크 다시 보내기
              </Button>
              <Button variant="text" disabled={busy} onClick={() => setRejecting("reject_reopen")}>
                반려하고 다시 받기
              </Button>
            </div>
          </>
        )}
      </Stack>
      {rejecting && (
        <ReasonModal
          title={rejecting === "reject" ? "반려" : "반려하고 다시 받기"}
          label={rejecting === "reject" ? "반려 사유 (5자 이상)" : "반려 사유 (5자 이상). 실제 담당자를 교회 연락처로 확인한 뒤 쓰세요. 이 계정은 바로 새 신청을 받을 수 있습니다."}
          busy={busy}
          err={err}
          onClose={() => setRejecting(null)}
          onSubmit={(reason) => void decide({ decision: rejecting, reason }, "반려했습니다.").then(() => setRejecting(null))}
        />
      )}
    </div>
  );
}

/** Reactivation (9.12) and password reset (9.7) requests: one link to a chosen notify email. */
function LegacyRequestCard({ r, isAdmin, onChanged }: { r: RequestItem; isAdmin: boolean; onChanged: (m: string) => void }) {
  const { act, busy, err, dialog } = useAct(onChanged);
  const [method, setMethod] = useState("");
  const [email, setEmail] = useState(r.kind === "registration" ? r.applicant?.emails[0] ?? "" : r.accountEmails[0]?.emailId ?? "");
  const [recovery, setRecovery] = useState("");
  const [rejecting, setRejecting] = useState(false);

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
  const reject = (reason: string) =>
    act(() => call(r.kind === "registration" ? "decideRegistration" : "decidePasswordReset", { requestId: r.requestId, decision: "reject", reason }), "반려했습니다.");

  const kindText = r.kind === "registration" ? "정지 해제 등록" : "비밀번호 재설정 요청";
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
          <dt>담당자</dt>
          <dd>{r.applicant.name}</dd>
          <dt>연락처</dt>
          <dd>{r.applicant.phone}</dd>
          <dt>확인된 이메일</dt>
          <dd>{r.applicant.emails.join(", ")}</dd>
        </dl>
      )}
      {!r.canDecide && <p className="muted">{r.approverType === "chair" ? "위원장이 처리할 신청입니다 (3일이 지나면 관리자도 처리할 수 있습니다)." : "관리자가 처리할 신청입니다."}</p>}
      {r.canDecide && r.status === "pending" && (
        <Stack>
          <LegacyMethodPicker value={method} onChange={setMethod} />
          {r.kind === "registration" ? (
            <Field label="등록 완료 링크를 보낼 주소 (본인에게 직접 확인한 주소)">
              <select value={email} onChange={(e) => setEmail(e.target.value)}>
                {r.applicant?.emails.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </Field>
          ) : r.accountEmails.length ? (
            <Field label="재설정 링크를 보낼 알림 이메일">
              <select value={email} onChange={(e) => setEmail(e.target.value)}>
                {r.accountEmails.map((x) => (
                  <option key={x.emailId} value={x.emailId}>
                    {x.email}
                  </option>
                ))}
              </select>
            </Field>
          ) : isAdmin ? (
            <Field label="복구용 주소 (확인된 알림 이메일이 없음)" hint="이 주소로 6자리 코드가 먼저 가고, 담당자가 [비밀번호를 잊었어요] 화면에 코드를 넣으면 링크가 갑니다.">
              <input type="email" value={recovery} onChange={(e) => setRecovery(e.target.value)} placeholder="담당자에게 직접 확인한 주소" />
            </Field>
          ) : (
            <p className="warn">이 계정에는 확인된 알림 이메일이 없습니다. 관리자에게 처리를 부탁해 주세요.</p>
          )}
          <ErrorLine msg={err} />
          <div className="row">
            <Button variant="primary" disabled={busy || method.trim().length < 2 || (r.kind === "password_reset" && !r.accountEmails.length && !recovery)} onClick={() => void approve()}>
              승인
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => setRejecting(true)}>
              반려
            </Button>
          </div>
        </Stack>
      )}
      {r.canDecide && r.status === "approved" && r.kind === "registration" && (
        <Stack>
          <p className="muted">
            {r.deliveryEmail}로 링크를 보냈습니다 ({fmtTime(r.linkSentAt)}). 링크는 72시간 유효합니다.
          </p>
          <ErrorLine msg={err} />
          <div className="row">
            <Button disabled={busy} onClick={() => void act(() => call("decideRegistration", { requestId: r.requestId, decision: "resend" }), "새 링크를 보냈습니다. 이전 링크는 쓸 수 없습니다.")}>
              링크 다시 보내기
            </Button>
          </div>
        </Stack>
      )}
      {rejecting && <ReasonModal title="반려" label="반려 사유 (5자 이상)" busy={busy} err={err} onClose={() => setRejecting(false)} onSubmit={(reason) => void reject(reason).then(() => setRejecting(false))} />}
    </div>
  );
}

const RELEASE_DEFAULT_REASON = "개인 이메일 이전 요청";

function ReleaseCard({ r, onChanged }: { r: ReleaseItem; onChanged: (m: string) => void }) {
  const { act, busy, err, dialog } = useAct(onChanged);
  const [method, setMethod] = useState("");
  const [note, setNote] = useState("");
  const [reason, setReason] = useState(RELEASE_DEFAULT_REASON);
  const [refusing, setRefusing] = useState(false);
  const methodOk = !!method && (method !== "other" || note.trim().length >= 2);
  const decide = (data: Record<string, unknown>, ok: string) => act(() => call("decideReleaseRequest", { requestId: r.requestId, ...data }), ok);
  const m = { method, methodNote: method === "other" ? note : undefined };
  const stateText = r.conflictKind === "primary" ? "로그인 아이디(계정 이메일)" : r.conflictState === "pending" ? "등록 신청 중인 개인 이메일" : "사용 중인 로그인용 개인 이메일";

  return (
    <div className="card">
      {dialog}
      <div className="row">
        <span className="badge warn">초기화 요청</span>
        <span className="spacer" />
        <span className="muted">
          {fmtTime(r.createdAt)} · {fmtTime(r.expiresAt)}에 자동으로 닫힘
        </span>
      </div>
      <h3>
        {r.targetLabel} <span className="muted">({ACCOUNT_TYPE_TEXT[r.targetAccountType] ?? r.targetAccountType} · {r.targetAccountId})</span>
      </h3>
      <p>
        {r.source === "alias_change" ? (
          <>
            <b>{r.forLabel}</b> 계정의 담당자가 로그인용 개인 이메일을 바꾸려는데, 그 주소가 이 계정의 {stateText}입니다.
          </>
        ) : (
          <>
            <b>{r.forLabel}</b> 계정에 등록하려는 사람의 개인 이메일이 이 계정의 {stateText}입니다.
          </>
        )}
      </p>
      {r.applicant && (
        <dl className="kv">
          <dt>요청한 사람</dt>
          <dd>{r.applicant.name || "-"}</dd>
          <dt>교인번호</dt>
          <dd>{r.applicant.memberNo || "-"}</dd>
          <dt>전화</dt>
          <dd>{r.applicant.phone ? formatUsPhone(r.applicant.phone) : "-"}</dd>
          <dt>개인 이메일</dt>
          <dd>{r.email ?? "-"}</dd>
        </dl>
      )}
      <Notice tone="info">요청만으로는 아무것도 바뀌지 않습니다. 교회가 이미 알고 있는 연락처로 지금 담당자에게 확인한 뒤 처리해 주세요. 아니면 거절합니다.</Notice>
      {!r.canDecide && <p className="muted">{r.approverType === "chair" ? "위원장이 처리할 요청입니다 (3일이 지나면 관리자도 처리할 수 있습니다)." : "관리자가 처리할 요청입니다."}</p>}
      {r.canDecide && (
        <Stack>
          {r.conflictKind === "primary" ? (
            <p className="muted">이 주소는 그 계정의 로그인 아이디라 초기화해도 풀리지 않습니다. 관리자의 로그인 아이디 변경이나 다른 개인 이메일을 쓰도록 안내하고 닫아 주세요.</p>
          ) : (
            <>
              <MethodSelect label="지금 담당자에게 확인한 방법" value={method} note={note} onChange={setMethod} onNote={setNote} />
              {r.conflictState === "active" && (
                <Field label="초기화 사유" hint="이 계정의 담당자 정보와 로그인 수단을 지웁니다(9.14.3과 같음).">
                  <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
                </Field>
              )}
            </>
          )}
          <ErrorLine msg={err} />
          <div className="row">
            {r.conflictKind === "primary" ? (
              <Button variant="primary" disabled={busy} onClick={() => void decide({ decision: "close_primary" }, "안내로 닫았습니다.")}>
                안내로 닫기
              </Button>
            ) : r.conflictState === "active" ? (
              <Button
                variant="danger-solid"
                disabled={busy || !methodOk || reason.trim().length < 5}
                onClick={() => {
                  if (window.confirm(`${r.targetLabel} 계정을 초기화합니다. 지금 담당자는 즉시 로그인할 수 없게 됩니다. 계속할까요?`)) {
                    void decide({ decision: "reset", ...m, reason: reason.trim() }, "초기화했습니다. 요청한 사람에게 결과를 알렸습니다.");
                  }
                }}
              >
                초기화
              </Button>
            ) : (
              <Button variant="danger" disabled={busy || !methodOk} onClick={() => void decide({ decision: "reject_registration", ...m }, "그 신청을 반려했습니다. 주소가 풀렸습니다.")}>
                그 신청 반려
              </Button>
            )}
            <Button variant="text" disabled={busy} onClick={() => setRefusing(true)}>
              거절
            </Button>
          </div>
        </Stack>
      )}
      {refusing && (
        <ReasonModal
          title="거절"
          label="거절 사유 (5자 이상, 요청한 사람에게는 보이지 않습니다)"
          busy={busy}
          err={err}
          onClose={() => setRefusing(false)}
          onSubmit={(why) => void decide({ decision: "reject", reason: why }, "거절했습니다.").then(() => setRefusing(false))}
        />
      )}
    </div>
  );
}

export function RegistrationsPage() {
  const { account } = useSession();
  const [items, setItems] = useState<RequestItem[] | null>(null);
  const [releases, setReleases] = useState<ReleaseItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const load = () =>
    Promise.all([call<{ requests: RequestItem[] }>("listRegistrationRequests"), call<{ requests: ReleaseItem[] }>("listReleaseRequests")])
      .then(([a, b]) => {
        setItems(a.requests);
        setReleases(b.requests);
      })
      .catch((e) => setErr(messageOf(e)));
  useEffect(() => {
    void load();
  }, []);
  const changed = (m: string) => {
    setDone(m);
    void load();
  };
  const empty = items !== null && releases !== null && items.length === 0 && releases.length === 0;
  return (
    <StaffLayout allow={["chair", "admin"]}>
      <main className="page narrow">
        <div className="row page-head">
          <h1>등록 승인</h1>
          <span className="spacer" />
          <button className="btn ghost" onClick={() => void load()}>
            새로 고침
          </button>
        </div>
        <p className="muted">신청한 사람이 실제로 정해진 담당자인지 교회가 알고 있는 연락처나 대면으로 확인한 뒤 승인해 주세요.</p>
        <ErrorLine msg={err} />
        {done && (
          <p className="card ok" role="status">
            {done}
          </p>
        )}
        {items === null ? <p>불러오는 중…</p> : empty ? <p className="card">처리할 신청이 없습니다.</p> : null}
        <Stack>
          {items?.map((r) =>
            r.isNew ? (
              <NewRegistrationCard key={`${r.requestId}-${r.status}-${r.approvalGen}`} r={r} onChanged={changed} />
            ) : (
              <LegacyRequestCard key={`${r.requestId}-${r.status}`} r={r} isAdmin={account?.accountType === "admin"} onChanged={changed} />
            ),
          )}
          {!!releases?.length && <h2>초기화 요청</h2>}
          {releases?.map((r) => <ReleaseCard key={r.requestId} r={r} onChanged={changed} />)}
        </Stack>
      </main>
    </StaffLayout>
  );
}
