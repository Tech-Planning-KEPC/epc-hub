// /admin/audit: 감사 기록 (auditLogs, 관리자·재정부만, 10.2).
import { useEffect, useState } from "react";
import { call } from "../../lib/api";
import { StaffLayout } from "../../components/StaffLayout";
import { ErrorLine } from "./components";
import { fmtTime, messageOf } from "./flows";

interface Log {
  id: string;
  action: string;
  actor: { accountId: string; authUid: string } | string;
  target: string | null;
  reason: string | null;
  details: Record<string, unknown> | null;
  at: number | null;
}

const ACTION_TEXT: Record<string, string> = {
  "redirect.set": "리다이렉트 설정",
  "redirect.change": "리다이렉트 변경",
  "redirect.clear": "리다이렉트 해제",
  "claim.rotate_links": "청구인 링크 재발급",
  "account.create": "계정 생성",
  "account.reset.start": "계정 리셋 시작",
  "account.reset": "계정 리셋",
  "account.quarantine": "긴급 격리",
  "account.suspend": "계정 정지",
  "account.reactivate": "정지 해제",
  "account.close": "계정 종료",
  "account.reissue_registration": "등록 권한 재발급",
  "registration.submit": "등록 신청",
  "registration.approve": "등록 승인",
  "registration.reject": "등록 반려",
  "registration.resend_link": "등록 링크 다시 보냄",
  "registration.expire": "등록 신청 만료",
  "credential.registration": "등록 완료 (새 로그인)",
  "credential.change": "비밀번호 변경",
  "credential.reset": "비밀번호 재설정",
  "credential.operator": "운영자 링크로 등록",
  "password_reset.request": "비밀번호 재설정 요청",
  "password_reset.approve": "비밀번호 재설정 승인",
  "password_reset.reject": "비밀번호 재설정 반려",
  "password_reset.admin_send": "관리자가 재설정 링크 보냄",
  "password_reset.recovery_verified": "복구용 주소 확인",
  "notify_email.add": "알림 이메일 추가",
  "notify_email.verify": "알림 이메일 확인",
  "notify_email.remove": "알림 이메일 삭제",
  "profile.update": "내 정보 수정",
  "redirect.auto_clear": "리다이렉트 자동 해제",
  "operator.bootstrap_admin": "첫 관리자 설치",
  "operator.recover_admin": "운영자 복구",
};

const actorText = (a: Log["actor"]) => (typeof a === "string" ? ({ system: "시스템", operator: "운영자", claimant: "청구자·신청자" } as Record<string, string>)[a] ?? a : a.accountId);

export function AdminAuditPage() {
  const [logs, setLogs] = useState<Log[]>([]);
  const [target, setTarget] = useState("");
  const [more, setMore] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function load(reset: boolean) {
    setBusy(true);
    setErr(null);
    try {
      const before = reset ? undefined : logs[logs.length - 1]?.at ?? undefined;
      const t = target.trim();
      const r = await call<{ logs: Log[] }>("listAuditLogs", { limit: 50, ...(before ? { beforeMs: before } : {}), ...(t ? { target: t.includes("/") ? t : `users/${t}` } : {}) });
      setLogs(reset ? r.logs : [...logs, ...r.logs]);
      setMore(r.logs.length === 50);
    } catch (e) {
      setErr(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load(true);
  }, []);

  return (
    <StaffLayout allow={["admin", "finance"]}>
      <main className="page">
        <h1>감사 기록</h1>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void load(true);
          }}
        >
          <input placeholder="대상 (예: 계정 아이디 또는 departments/10.1)" value={target} onChange={(e) => setTarget(e.target.value)} style={{ flex: 1, minWidth: 220, padding: "0.55rem", fontSize: 16, border: "1px solid var(--line)", borderRadius: 8 }} />
          <button className="btn" disabled={busy}>찾기</button>
        </form>
        <ErrorLine msg={err} />
        <div className="table-wrap" style={{ marginTop: "0.75rem" }}>
          <table className="table">
            <thead>
              <tr>
                <th>시각</th>
                <th>작업</th>
                <th>처리한 계정</th>
                <th>대상</th>
                <th className="hide-phone">사유·내용</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <tr key={l.id}>
                  <td>{fmtTime(l.at)}</td>
                  <td>{ACTION_TEXT[l.action] ?? l.action}</td>
                  <td>{actorText(l.actor)}</td>
                  <td>{l.target ?? "-"}</td>
                  <td className="hide-phone">
                    {l.reason && <div>{l.reason}</div>}
                    {l.details && <div className="audit-details">{JSON.stringify(l.details)}</div>}
                  </td>
                </tr>
              ))}
              {!busy && logs.length === 0 && (
                <tr>
                  <td colSpan={5} className="muted">
                    기록이 없습니다.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {more && logs.length > 0 && (
          <button className="btn" style={{ marginTop: "0.75rem" }} disabled={busy} onClick={() => void load(false)}>
            더 보기
          </button>
        )}
      </main>
    </StaffLayout>
  );
}
