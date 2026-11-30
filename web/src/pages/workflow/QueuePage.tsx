// /app — my approval queue (design 8.2 결재 대기 목록). Desktop: list + detail side by side (3.1).
import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession, type MyAccount } from "../../lib/session";
import { call } from "../../lib/api";
import { ClaimList } from "./ClaimList";
import { useClaimList, type ListSpec } from "./useClaims";
import type { AdminQueueResult } from "./adminApi";

export type QueueTab = "mine" | "finance_review" | "check_pending";

export function queueSpec(me: MyAccount | null, tab: QueueTab): ListSpec | null {
  if (!me) return null;
  if (me.accountType === "dept" || me.accountType === "chair") return { kind: "assigned", accountId: me.accountId };
  if (me.accountType === "finance") return { kind: "status", status: tab === "check_pending" ? "check_pending" : "finance_review" };
  return null;
}

/** The queue list, also shown next to the claim detail on computers. */
export function QueueList({ activeId }: { activeId?: string }) {
  const { account } = useSession();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as QueueTab) || "finance_review";
  const { items, loading, error } = useClaimList(queueSpec(account, tab));
  if (!account) return null;
  if (account.accountType === "admin") return <AdminSummary />;
  return (
    <div>
      {account.accountType === "finance" && (
        <div className="wf-tabs">
          <button className={`btn${tab !== "check_pending" ? " on" : ""}`} onClick={() => setParams({ tab: "finance_review" })}>
            재정부 확인 대기
          </button>
          <button className={`btn${tab === "check_pending" ? " on" : ""}`} onClick={() => setParams({ tab: "check_pending" })}>
            수표 발송 대기
          </button>
          {tab === "check_pending" && (
            <Link className="btn ghost" to={PATHS.financePayments}>수표 발송 화면으로</Link>
          )}
        </div>
      )}
      <ClaimList items={items} activeId={activeId} loading={loading} error={error} empty="지금 처리할 청구서가 없습니다." />
    </div>
  );
}

function AdminSummary() {
  const [r, setR] = useState<AdminQueueResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    call<AdminQueueResult>("listAdminQueue", {}).then(setR).catch((e) => setErr(e.message));
  }, []);
  if (err) return <p className="error">{err}</p>;
  if (!r) return <p className="muted">불러오는 중…</p>;
  const noFinance = (r.finance?.activeAccounts ?? 0) === 0 && (r.finance?.openWork ?? 0) > 0;
  return (
    <div className="stack">
      <div className="card">
        <h3 style={{ marginTop: 0 }}>관리자 대기열</h3>
        <p>
          위원장 단계 재지정을 기다리는 청구 <strong>{r.queue?.length ?? 0}건</strong>, 처리자 없음{" "}
          <strong>{r.noHandler?.length ?? 0}건</strong>
        </p>
        {noFinance && <p className="error">재정부 처리자가 없습니다. 재정부 단계 청구 {r.finance?.openWork}건이 기다리고 있습니다.</p>}
        <Link className="btn primary" to={PATHS.adminQueue}>관리자 대기열 열기</Link>
      </div>
      <p className="muted">관리자는 청구서를 볼 수만 있습니다. 전체 청구는 [청구 이력]에서 찾아보세요.</p>
    </div>
  );
}

export default function QueuePage() {
  const loc = useLocation();
  const flash = (loc.state as { flash?: string } | null)?.flash;
  return (
    <StaffLayout>
      <main className="page">
        <h1>결재 대기</h1>
        {flash && <p className="ok">{flash}</p>}
        <div className="split">
          <QueueList />
          <div className="card wf-only-wide muted" style={{ alignSelf: "start" }}>
            왼쪽 목록에서 청구서를 고르면 여기에 내용이 보입니다.
          </div>
        </div>
      </main>
    </StaffLayout>
  );
}
