// /app — my approval queue (design 8.2 결재 대기 목록, 8.3.4 ⑪). Computers (>= 1024px): list (360px) + detail.
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession, type MyAccount } from "../../lib/session";
import { call } from "../../lib/api";
import { markFirstStaffList } from "../../lib/performance";
import { Empty, LinkButton, Notice, Skeleton, Toast } from "../../ui";
import { ClaimList } from "./ClaimList";
import { useClaimList, type ListSpec } from "./useClaims";
import type { AdminQueueResult } from "./adminApi";
import { myRedirectText, useMyRedirect } from "./useMyRedirect";

export type QueueTab = "mine" | "finance_review" | "check_pending";

export function queueSpec(me: MyAccount | null, tab: QueueTab): ListSpec | null {
  if (!me) return null;
  if (me.accountType === "dept" || me.accountType === "chair") return { kind: "assigned", accountId: me.accountId };
  if (me.accountType === "finance") return { kind: "status", status: tab === "check_pending" ? "check_pending" : "finance_review" };
  return null;
}

/** The queue list, also shown next to the claim detail on computers. With `title` it renders the page heading
 *  "결재 대기" with the count. */
export function QueueList({ activeId, title }: { activeId?: string; title?: boolean }) {
  const { account } = useSession();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as QueueTab) || "finance_review";
  const { items, loading, error } = useClaimList(queueSpec(account, tab));
  const myRedirect = useMyRedirect(account);
  useEffect(() => {
    if (account && account.accountType !== "admin" && !loading && !error) markFirstStaffList();
  }, [account, loading, error]);
  if (!account) return null;
  const heading = title ? (
    <div className="row page-head wf-queue-head">
      <h1>결재 대기</h1>
      {account.accountType !== "admin" && !loading && !error && <span className="wf-count">{items.length}건</span>}
    </div>
  ) : null;
  if (account.accountType === "admin") return <>{heading}<AdminSummary /></>;
  return (
    <div>
      {heading}
      {myRedirect && (
        <Notice tone="info" className="wf-block">
          {myRedirectText(myRedirect)}. 이 부서 청구는 볼 수 있지만 승인·반려는 할 수 없습니다.
          {myRedirect.pendingOnMe > 0 && ` 처리 대기 (위임 중) ${myRedirect.pendingOnMe}건.`}
        </Notice>
      )}
      {account.accountType === "finance" && (
        <div className="wf-tabs" role="group" aria-label="목록 고르기">
          <button className={`btn${tab !== "check_pending" ? " on" : ""}`} aria-pressed={tab !== "check_pending"} onClick={() => setParams({ tab: "finance_review" })}>
            재정부 확인 대기
          </button>
          <button className={`btn${tab === "check_pending" ? " on" : ""}`} aria-pressed={tab === "check_pending"} onClick={() => setParams({ tab: "check_pending" })}>
            승인 청구서 목록
          </button>
          {tab === "check_pending" && (
            <LinkButton variant="text" to={PATHS.financePayments}>수표 메뉴로</LinkButton>
          )}
        </div>
      )}
      {account.accountType === "finance" && tab === "check_pending" && (
        <p className="muted">승인한 청구 내용을 확인하는 목록입니다. 수표 발송은 수표 메뉴에서 처리하세요.</p>
      )}
      <ClaimList items={items} activeId={activeId} loading={loading} error={error}
        empty={account.accountType === "finance" && tab === "check_pending" ? "표시할 승인 청구서가 없습니다" : "결재할 청구가 없습니다"} />
    </div>
  );
}

function AdminSummary() {
  const [r, setR] = useState<AdminQueueResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    call<AdminQueueResult>("listAdminQueue", {}).then(setR).catch((e) => setErr(e.message));
  }, []);
  useEffect(() => { if (r) markFirstStaffList(); }, [r]);
  if (err) return <Notice tone="error">{err}</Notice>;
  if (!r) return <Skeleton rows={2} />;
  const noFinance = (r.finance?.activeAccounts ?? 0) === 0 && (r.finance?.openWork ?? 0) > 0;
  return (
    <div className="stack">
      <div className="card">
        <h2 className="card-title">관리자 대기열</h2>
        <p>
          위원장 단계 재지정을 기다리는 청구 <strong>{r.queue?.length ?? 0}건</strong>, 처리자 없음{" "}
          <strong>{r.noHandler?.length ?? 0}건</strong>
        </p>
        {noFinance && <Notice tone="error">재정부 처리자가 없습니다. 재정부 단계 청구 {r.finance?.openWork}건이 기다리고 있습니다.</Notice>}
        <LinkButton variant="primary" to={PATHS.adminQueue} className="wf-mt">관리자 대기열 열기</LinkButton>
      </div>
      <p className="muted">관리자는 청구서를 볼 수만 있습니다. 전체 청구는 [청구 이력]에서 찾아보세요.</p>
    </div>
  );
}

export default function QueuePage() {
  const loc = useLocation();
  const nav = useNavigate();
  const [flash, setFlash] = useState<string | null>((loc.state as { flash?: string } | null)?.flash ?? null);
  // A new flash arrives with each navigation back from an approval / rejection.
  useEffect(() => {
    const f = (loc.state as { flash?: string } | null)?.flash;
    if (f) setFlash(f);
  }, [loc.key, loc.state]);
  return (
    <StaffLayout>
      <main className="page">
        <div className="split wf-split">
          <QueueList title />
          <div className="wf-only-wide wf-detail-empty">
            <Empty icon="inbox">왼쪽 목록에서 청구서를 고르면 여기에 내용이 보입니다.</Empty>
          </div>
        </div>
        <Toast
          message={flash}
          duration={5000}
          onDone={() => {
            setFlash(null);
            // Drop the flash from history so a reload or "back" does not show it again.
            nav({ pathname: loc.pathname, search: loc.search }, { replace: true, state: null });
          }}
        />
      </main>
    </StaffLayout>
  );
}
