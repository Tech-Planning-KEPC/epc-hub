// /app/history — claims I can view (viewerIds), or all claims with a status filter for finance/admin.
import { useSearchParams } from "react-router-dom";
import { CLAIM_STATUSES, type ClaimStatus } from "@shared/constants";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { ClaimList } from "./ClaimList";
import { STATUS_LABEL } from "./format";
import { useClaimList, type ListSpec } from "./useClaims";

export default function HistoryPage() {
  const { account } = useSession();
  const [params, setParams] = useSearchParams();
  const status = params.get("status") as ClaimStatus | null;
  const all = account?.accountType === "finance" || account?.accountType === "admin";
  const spec: ListSpec | null = !account
    ? null
    : all
      ? status
        ? { kind: "status", status }
        : { kind: "all" }
      : { kind: "viewer", accountId: account.accountId };
  const { items, loading, error } = useClaimList(spec, 200);
  const shown = !all && status ? items.filter((c) => c.status === status) : items;
  return (
    <StaffLayout>
      <main className="page">
        <h1>청구 이력</h1>
        <div className="field" style={{ maxWidth: 320 }}>
          <label htmlFor="wf-status">상태</label>
          <select id="wf-status" value={status ?? ""} onChange={(e) => setParams(e.target.value ? { status: e.target.value } : {})}>
            <option value="">전체</option>
            {CLAIM_STATUSES.map((s) => (
              <option key={s} value={s}>{STATUS_LABEL[s]}</option>
            ))}
          </select>
        </div>
        {!all && <p className="muted">내 부서·위원회와 내가 결재한 청구서가 보입니다 (최근 200건).</p>}
        <ClaimList items={shown} loading={loading} error={error} empty="청구서가 없습니다." />
      </main>
    </StaffLayout>
  );
}
