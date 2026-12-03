// /admin/mail/jobs — failed / retrying / unknown mail jobs with [다시 보내기] (design 7.2 step 4).
import { useEffect, useState } from "react";
import { call, ApiError } from "../../lib/api";
import { StaffLayout } from "../../components/StaffLayout";
import { fmtTime, type MailJobRow } from "./types";
import { PageTitle } from "../../ui";

const STATUS: Record<string, string> = { failed: "실패", retry: "다시 시도 예정", unknown: "확인 안 됨", no_recipient: "발송 대상 없음" };
const TYPE: Record<string, string> = {
  approval_request: "결재 요청",
  claim_received: "접수 확인",
  claim_rejected: "반려 안내",
  check_sent: "수표 발송",
  deposit_reminder: "입금 안내",
  finance_review_request: "재정부 확인 요청",
  registration_approved: "등록 승인",
  password_reset_link: "비밀번호 재설정",
  notify_email_code: "알림 이메일 확인 코드",
  claimant_email_code: "청구인 확인 코드",
  problem_report: "문제 신고",
  approved_claim_withdrawn: "승인된 청구 취소 안내",
  approved_claim_resubmitted: "승인된 청구 수정 안내",
  mail_sender_test: "발송 설정 시험",
};
const ERR: Record<string, string> = {
  smtp_550: "받는 주소가 거부됨",
  envelope_rejected: "받는 주소가 거부됨",
  sender_not_configured: "발송 설정 없음",
  secret_unavailable: "앱 비밀번호를 읽지 못함",
  smtp_quota: "하루 발송 한도 초과",
  unknown_after_retry: "발송 여부 확인 불가",
  holder_changed: "승인 당시 담당자가 바뀜",
  report_config_error: "문제 신고 수신 주소 설정 확인 필요",
};
const errText = (c: string | null) => (c ? (ERR[c] ?? (c.endsWith("_retries_exhausted") ? "여러 번 시도했지만 실패" : c)) : "");

function Inner() {
  const [filter, setFilter] = useState<"all" | "failed" | "retry" | "unknown">("all");
  const [rows, setRows] = useState<MailJobRow[] | null>(null);
  const [today, setToday] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function load() {
    try {
      const r = await call<{ items: MailJobRow[]; todaySent: number }>("adminListMailJobs", { status: filter });
      setRows(r.items);
      setToday(r.todaySent);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }
  useEffect(() => void load(), [filter]);

  async function retry(id: string) {
    setBusyId(id);
    setErr(null);
    try {
      await call("adminRetryMailJob", { jobId: id });
      await load();
    } catch (e) {
      setErr(e instanceof ApiError || e instanceof Error ? e.message : "오류가 발생했습니다.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <main className="page">
      <PageTitle>발송 실패</PageTitle>
      <p className="muted">오늘 보낸 메일 {today.toLocaleString()}통. 받는 주소가 거부된 메일은 주소를 고친 뒤 다시 보내 주세요.</p>
      <div className="row">
        {(["all", "failed", "retry", "unknown"] as const).map((f) => (
          <button key={f} className={`btn ${filter === f ? "primary" : "ghost"}`} onClick={() => setFilter(f)}>
            {f === "all" ? "전체" : STATUS[f]}
          </button>
        ))}
      </div>
      {err && <p className="error">{err}</p>}
      {!rows ? (
        <p>불러오는 중…</p>
      ) : rows.length === 0 ? (
        <p className="ok">보내지 못한 메일이 없습니다.</p>
      ) : (
        <>
          <div className="ui-table-scroll table-wrap hide-phone">
            <table className="table">
              <thead>
                <tr><th>상태</th><th>종류</th><th>받는 주소</th><th>시도</th><th>오류</th><th>마지막 처리</th><th /></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td><span className={`badge ${r.status === "failed" ? "danger" : "warn"}`}>{STATUS[r.status] ?? r.status}</span></td>
                    <td>{TYPE[r.type] ?? r.type}{r.role === "cc" ? " (참조)" : ""}</td>
                    <td>{r.address}</td>
                    <td className="num">{r.attempts}</td>
                    <td>{errText(r.lastError)}</td>
                    <td>{fmtTime(r.updatedAtMs)}{r.status === "retry" ? ` → ${fmtTime(r.nextAttemptAtMs)}` : ""}</td>
                    <td>{r.status === "failed" && <button className="btn" disabled={busyId === r.id} onClick={() => retry(r.id)}>다시 보내기</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="stack only-phone">
            {rows.map((r) => (
              <div key={r.id} className="card stack">
                <div className="row">
                  <span className={`badge ${r.status === "failed" ? "danger" : "warn"}`}>{STATUS[r.status] ?? r.status}</span>
                  <strong>{TYPE[r.type] ?? r.type}{r.role === "cc" ? " (참조)" : ""}</strong>
                </div>
                <div>{r.address}</div>
                <div className="muted">시도 {r.attempts}번 · {errText(r.lastError)} · {fmtTime(r.updatedAtMs)}</div>
                {r.status === "failed" && <button className="btn" disabled={busyId === r.id} onClick={() => retry(r.id)}>다시 보내기</button>}
              </div>
            ))}
          </div>
        </>
      )}
    </main>
  );
}

export default function MailJobsPage() {
  return (
    <StaffLayout allow={["admin"]}>
      <Inner />
    </StaffLayout>
  );
}
