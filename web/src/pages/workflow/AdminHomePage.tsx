// /admin — 관리자 홈 (design 13 모니터링, 8.2): counts that need attention, links to the admin screens, and the
// claim-entry QR code (8.1). Counts come from existing reads: listAdminQueue, adminListMailJobs, users query.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { collection, getCountFromServer, query, where } from "firebase/firestore";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { call } from "../../lib/api";
import { firestore } from "../../lib/firebaseFirestore";
import { Button, Icon, Notice, PageTitle, Skeleton, type IconName } from "../../ui";
import type { AdminQueueResult } from "./adminApi";
import { SIGNATURE_SETTINGS_PATH } from "../signatures/api";

const MAIL_COUNT_LIMIT = 200;

const sources = {
  queue: { label: "관리자 대기열", to: PATHS.adminQueue },
  mail: { label: "메일 발송 실패", to: PATHS.adminMailJobs },
  unregistered: { label: "미등록 계정", to: PATHS.adminAccounts },
  pendingApproval: { label: "등록 승인 대기", to: PATHS.registrations },
} as const;

type Source = keyof typeof sources;
type Count = { label: string; value: number; to: string; capped?: boolean };
type Counters = { todos: Count[]; todaySent?: number };
type Result = { phase: "loading" | "failed" } | { phase: "ready"; counts: Counters };
const keys = Object.keys(sources) as Source[];

async function fetchCounters(source: Source): Promise<Counters> {
  if (source === "queue") {
    const result = await call<AdminQueueResult>("listAdminQueue", {});
    return { todos: [
      { ...sources.queue, value: result.queue?.length ?? 0 },
      { ...sources.queue, label: "처리자 없는 청구", value: result.noHandler?.length ?? 0 },
    ] };
  }
  if (source === "mail") {
    const result = await call<{ items: unknown[]; todaySent: number }>("adminListMailJobs", { status: "failed", limit: MAIL_COUNT_LIMIT });
    return { todos: [{ ...sources.mail, value: result.items.length, capped: result.items.length >= MAIL_COUNT_LIMIT }], todaySent: result.todaySent };
  }
  const users = collection(firestore, "users");
  const status = source === "unregistered" ? "unregistered" : "pending_approval";
  const result = await getCountFromServer(query(users, where("status", "==", status)));
  return { todos: [{ ...sources[source], value: result.data().count }] };
}

/** To-do card (8.3.4 ⑭): only shown when there is something to handle. */
function Todo({ label, value, to, capped }: Count) {
  return (
    <Link to={to} className="adm-todo">
      <span className="adm-todo-count">{value}{capped ? "건 이상" : ""}</span>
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
  const [results, setResults] = useState<Partial<Record<Source, Result>>>({});
  const requests = useRef<Partial<Record<Source, symbol>>>({});

  async function load(source: Source) {
    const request = Symbol();
    requests.current[source] = request;
    setResults((previous) => ({ ...previous, [source]: { phase: "loading" } }));
    try {
      const counts = await fetchCounters(source);
      if (requests.current[source] === request) {
        setResults((previous) => ({ ...previous, [source]: { phase: "ready", counts } }));
      }
    } catch {
      if (requests.current[source] === request) {
        setResults((previous) => ({ ...previous, [source]: { phase: "failed" } }));
      }
    }
  }

  useEffect(() => {
    for (const source of keys) void load(source);
    return () => { requests.current = {}; };
  }, []);

  const allReady = keys.every((source) => results[source]?.phase === "ready");
  const todos = keys.flatMap((source) => {
    const result = results[source];
    return result?.phase === "ready" ? result.counts.todos.filter(({ value }) => value > 0) : [];
  });
  const todaySent = results.mail?.phase === "ready" ? results.mail.counts.todaySent : undefined;

  return (
    <StaffLayout allow={["admin"]}>
      <main className="page">
        <PageTitle>관리자 홈</PageTitle>
        <section aria-label="처리할 일" className="stack">
          {todos.length > 0 && (
            <div className="adm-todos">
              {todos.map((todo) => <Todo key={todo.label} {...todo} />)}
            </div>
          )}
          {keys.map((source) => {
            const result = results[source];
            if (result?.phase === "ready") return null;
            const entry = sources[source];
            return result?.phase === "failed" ? (
              <Notice key={source} tone="error" live>
                <div className="stack">
                  <p>{entry.label} 정보를 불러오지 못했습니다.</p>
                  <div className="row">
                    <Button onClick={() => void load(source)}>다시 시도</Button>
                    <Link to={entry.to}>화면 열기</Link>
                  </div>
                </div>
              </Notice>
            ) : (
              <div key={source} role="status" className="stack">
                <p className="muted">{entry.label} 정보를 불러오는 중…</p>
                <Skeleton rows={1} variant="row" />
              </div>
            );
          })}
          {allReady && todos.length === 0 && (
            <Notice tone="success" className="adm-gap">지금 처리할 일이 없습니다.</Notice>
          )}
          {todaySent !== undefined && <p className="muted adm-gap">오늘 보낸 메일 {todaySent}통</p>}
        </section>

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
