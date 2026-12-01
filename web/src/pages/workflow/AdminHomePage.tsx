// /admin — 관리자 홈 (design 13 모니터링, 8.2): counts that need attention, links to the admin screens, and the
// claim-entry QR code (8.1). Counts come from existing reads: listAdminQueue, adminListMailJobs, users query.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { collection, getCountFromServer, query, where } from "firebase/firestore";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { call } from "../../lib/api";
import { firestore } from "../../lib/firebase";
import type { AdminQueueResult } from "./adminApi";
import { ADMIN_OCR_PATH } from "./AdminOcrSettings";

export const ADMIN_QR_PATH = "/admin/qr";

interface Counts {
  queue: number | null;
  noHandler: number | null;
  unregistered: number | null;
  pendingApproval: number | null;
  failedMail: number | null;
  todaySent: number | null;
}

const EMPTY: Counts = { queue: null, noHandler: null, unregistered: null, pendingApproval: null, failedMail: null, todaySent: null };

function Stat({ label, value, to, warnAbove = 0 }: { label: string; value: number | null; to: string; warnAbove?: number }) {
  const warn = value !== null && value > warnAbove;
  return (
    <Link to={to} className="card" style={{ display: "block", color: "inherit", textDecoration: "none", minWidth: 160, flex: "1 1 160px" }}>
      <div className="muted">{label}</div>
      <div style={{ fontSize: "1.8rem", fontWeight: 700 }} className={warn ? "warn" : undefined}>
        {value === null ? "—" : value}
      </div>
    </Link>
  );
}

export default function AdminHomePage() {
  const [c, setC] = useState<Counts>(EMPTY);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    const fail = (what: string) => () => setErrors((e) => [...e, what]);
    call<AdminQueueResult>("listAdminQueue", {})
      .then((r) => setC((p) => ({ ...p, queue: r.queue?.length ?? 0, noHandler: r.noHandler?.length ?? 0 })))
      .catch(fail("관리자 대기열"));
    call<{ items: unknown[]; todaySent: number }>("adminListMailJobs", { status: "failed", limit: 200 })
      .then((r) => setC((p) => ({ ...p, failedMail: r.items.length, todaySent: r.todaySent })))
      .catch(fail("메일 발송"));
    const users = collection(firestore, "users");
    getCountFromServer(query(users, where("status", "==", "unregistered")))
      .then((r) => setC((p) => ({ ...p, unregistered: r.data().count })))
      .catch(fail("미등록 계정"));
    getCountFromServer(query(users, where("status", "==", "pending_approval")))
      .then((r) => setC((p) => ({ ...p, pendingApproval: r.data().count })))
      .catch(fail("승인 대기 계정"));
  }, []);

  return (
    <StaffLayout allow={["admin"]}>
      <main className="page">
        <h1>관리자 홈</h1>
        {errors.length > 0 && <p className="error">불러오지 못한 항목: {errors.join(", ")}</p>}
        <div className="row" style={{ flexWrap: "wrap", gap: "0.75rem", alignItems: "stretch" }}>
          <Stat label="관리자 대기열" value={c.queue} to={PATHS.adminQueue} />
          <Stat label="처리자 없는 청구" value={c.noHandler} to={PATHS.adminQueue} />
          <Stat label="미등록 계정" value={c.unregistered} to={PATHS.adminAccounts} />
          <Stat label="등록 승인 대기" value={c.pendingApproval} to={PATHS.registrations} />
          <Stat label="메일 발송 실패" value={c.failedMail} to={PATHS.adminMailJobs} />
          <Stat label="오늘 보낸 메일" value={c.todaySent} to={PATHS.adminMailJobs} warnAbove={Number.MAX_SAFE_INTEGER} />
        </div>

        <h2>관리 화면</h2>
        <div className="row" style={{ flexWrap: "wrap", gap: "0.5rem" }}>
          <Link className="btn" to={PATHS.approverHistory}>청구서 검색</Link>
          <Link className="btn" to={PATHS.adminQueue}>관리자 대기열·처리자 없음</Link>
          <Link className="btn" to={PATHS.committeeDepartments}>위원회 부서·리다이렉트 이력</Link>
          <Link className="btn" to={PATHS.adminAccounts}>계정</Link>
          <Link className="btn" to={PATHS.registrations}>등록 승인</Link>
          <Link className="btn" to={PATHS.adminCodes}>위원회·부서</Link>
          <Link className="btn" to={PATHS.financeCsv}>CSV</Link>
          <Link className="btn" to={PATHS.adminMail}>메일 설정</Link>
          <Link className="btn" to={PATHS.adminMailJobs}>메일 발송 실패</Link>
          <Link className="btn" to={PATHS.adminAudit}>감사 기록</Link>
          <Link className="btn" to={ADMIN_OCR_PATH}>영수증 자동 읽기</Link>
          <Link className="btn primary" to={ADMIN_QR_PATH}>청구서 작성 QR 코드</Link>
        </div>
      </main>
    </StaffLayout>
  );
}
