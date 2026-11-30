// Layout for logged-in position accounts. Wrap staff pages with <StaffLayout allow={[...]}>.
// Redirects to /login when there is no staff session. Menu items depend on account type.
import type { ReactNode } from "react";
import { Link, NavLink, Navigate, useLocation } from "react-router-dom";
import type { AccountType } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { useSession } from "../lib/session";

interface MenuItem {
  to: string;
  label: string;
  types: AccountType[];
}

const MENU: MenuItem[] = [
  { to: PATHS.approverQueue, label: "결재 대기", types: ["dept", "chair", "finance", "admin"] },
  { to: PATHS.approverHistory, label: "청구 이력", types: ["dept", "chair", "finance", "admin"] },
  { to: PATHS.committeeDepartments, label: "우리 위원회 부서", types: ["chair", "admin"] },
  { to: PATHS.registrations, label: "등록 승인", types: ["chair", "admin"] },
  { to: PATHS.financePayments, label: "수표 발송", types: ["finance"] },
  { to: PATHS.financeCodes, label: "항목 코드", types: ["finance"] },
  { to: PATHS.financeAliases, label: "상호 별칭", types: ["finance"] },
  { to: PATHS.financeCsv, label: "CSV", types: ["finance", "admin"] },
  { to: PATHS.adminHome, label: "관리자 홈", types: ["admin"] },
  { to: PATHS.adminAccounts, label: "계정", types: ["admin"] },
  { to: PATHS.adminCodes, label: "위원회·부서", types: ["admin"] },
  { to: PATHS.adminQueue, label: "관리자 대기열", types: ["admin"] },
  { to: PATHS.adminMail, label: "메일 설정", types: ["admin"] },
  { to: PATHS.adminMailJobs, label: "발송 실패", types: ["admin"] },
  { to: PATHS.adminAudit, label: "감사 기록", types: ["admin", "finance"] },
  { to: PATHS.me, label: "내 정보", types: ["dept", "chair", "finance", "admin"] },
];

export function StaffLayout({ allow, children }: { allow?: AccountType[]; children: ReactNode }) {
  const { loading, account, logout } = useSession();
  const loc = useLocation();
  if (loading) return <main className="page">불러오는 중…</main>;
  if (!account) return <Navigate to={PATHS.login} replace state={{ from: loc.pathname }} />;
  const items = MENU.filter((m) => m.types.includes(account.accountType));
  return (
    <>
      <header className="topbar no-print">
        <Link to={PATHS.approverQueue} className="brand">지출청구</Link>
        <nav>
          {items.map((m) => (
            <NavLink key={m.to} to={m.to} end className="btn ghost">
              {m.label}
            </NavLink>
          ))}
        </nav>
        <span className="spacer" />
        <span className="muted">
          {account.label}
          {account.holderName ? ` · ${account.holderName}` : ""}
        </span>
        <button className="btn" onClick={() => void logout()}>로그아웃</button>
      </header>
      {allow && !allow.includes(account.accountType) ? (
        <main className="page">이 화면을 볼 권한이 없습니다.</main>
      ) : (
        children
      )}
    </>
  );
}
