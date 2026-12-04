// /admin — 관리자 홈 (design 13 모니터링, 8.2): counts that need attention, links to the admin screens, and the
// claim-entry QR code (8.1). Counts come from existing reads: listAdminQueue, adminListMailJobs, users query.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { collection, getCountFromServer, query, where } from "firebase/firestore";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { call } from "../../lib/api";
import { firestore } from "../../lib/firebaseFirestore";
import { Icon, Notice, PageTitle, Skeleton, type IconName } from "../../ui";
import type { AdminQueueResult } from "./adminApi";
import { SIGNATURE_SETTINGS_PATH } from "../signatures/api";


interface Counts {
  queue: number | null;
  noHandler: number | null;
  unregistered: number | null;
  pendingApproval: number | null;
  failedMail: number | null;
  todaySent: number | null;
}

const EMPTY: Counts = { queue: null, noHandler: null, unregistered: null, pendingApproval: null, failedMail: null, todaySent: null };

/** To-do card (8.3.4 ⑭): only shown when there is something to handle. */
function Todo({ label, value, to }: { label: string; value: number; to: string }) {
  return (
    <Link to={to} className="adm-todo">
      <span className="adm-todo-count">{value}</span>
      <span className="adm-todo-label">{label}</span>
      <Icon name="chevron-right" className="adm-todo-chevron" />
    </Link>
  );
}

/** Menu tile: icon + one-line name. */
function Tile({ to, icon, label }: { to: string; icon: IconName; label: string }) {
  return (
    <Link to={to} className="adm-tile">
      <Icon name={icon} />
      <span>{label}</span>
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

  // Loading until every count answered or failed (5 count sources; todaySent comes with failedMail).
  const answered = [c.queue, c.unregistered, c.pendingApproval, c.failedMail].filter((v) => v !== null).length + errors.length;
  const loading = answered < 4;
  const todos = ([
    { label: "등록 승인 대기", value: c.pendingApproval, to: PATHS.registrations },
    { label: "관리자 대기열", value: c.queue, to: PATHS.adminQueue },
    { label: "처리자 없는 청구", value: c.noHandler, to: PATHS.adminQueue },
    { label: "메일 발송 실패", value: c.failedMail, to: PATHS.adminMailJobs },
    { label: "미등록 계정", value: c.unregistered, to: PATHS.adminAccounts },
  ] as { label: string; value: number | null; to: string }[]).filter((t): t is { label: string; value: number; to: string } => t.value !== null && t.value > 0);

  return (
    <StaffLayout allow={["admin"]}>
      <main className="page">
        <PageTitle>관리자 홈</PageTitle>
        {errors.length > 0 && <Notice tone="error" className="adm-gap">불러오지 못한 항목: {errors.join(", ")}</Notice>}
        {loading ? (
          <Skeleton rows={2} variant="row" />
        ) : todos.length > 0 ? (
          <div className="adm-todos" aria-label="할 일">
            {todos.map((t) => <Todo key={t.label} {...t} />)}
          </div>
        ) : (
          <Notice tone="success" className="adm-gap">지금 처리할 일이 없습니다.</Notice>
        )}
        {c.todaySent !== null && <p className="muted adm-gap">오늘 보낸 메일 {c.todaySent}통</p>}

        <h2 className="adm-section-title">관리 화면</h2>
        <nav className="adm-tiles" aria-label="관리 화면">
          <Tile to={PATHS.approverHistory} icon="search" label="청구서 검색" />
          <Tile to={PATHS.adminQueue} icon="inbox" label="관리자 대기열·처리자 없음" />
          <Tile to={PATHS.committeeDepartments} icon="list" label="위원회 부서·리다이렉트 이력" />
          <Tile to={PATHS.adminAccounts} icon="users" label="계정" />
          <Tile to={PATHS.registrations} icon="user" label="등록 승인" />
          <Tile to={PATHS.adminCodes} icon="grid" label="위원회·부서" />
          <Tile to={PATHS.financeCsv} icon="file" label="CSV" />
          <Tile to={PATHS.adminMail} icon="mail" label="메일 설정" />
          <Tile to={PATHS.adminMailJobs} icon="alert" label="메일 발송 실패" />
          <Tile to={PATHS.adminAudit} icon="list" label="감사 기록" />
          <Tile to={PATHS.adminOcr} icon="camera" label="영수증 자동 읽기" />
          <Tile to={SIGNATURE_SETTINGS_PATH} icon="file" label="승인 서명 설정" />
          <Tile to={PATHS.adminQr} icon="image" label="청구서 작성 QR 코드" />
        </nav>
      </main>
    </StaffLayout>
  );
}
