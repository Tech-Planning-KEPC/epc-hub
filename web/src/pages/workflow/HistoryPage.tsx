// /app/history — claims I can view (viewerIds), or for finance/admin the all-claims search
// (8.2 전체 청구서 검색: 상태·기간·위원회·부서) with paging so older claims stay reachable.
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { collection, getDocs } from "firebase/firestore";
import { CLAIM_STATUSES, type ClaimStatus } from "@shared/constants";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { firestore } from "../../lib/firebaseFirestore";
import { ClaimList } from "./ClaimList";
import { STATUS_LABEL } from "./format";
import { pacificDayStartMs, useClaimList, useClaimSearch, type ClaimSearch, type ListSpec } from "./useClaims";
import { FilterGrid, GridPair, PageTitle, Stack } from "../../ui";

const DAY_MS = 86_400_000;
/** "2026-11-30" → "2026-12-01" (calendar arithmetic, no time zone involved). */
const nextDate = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + DAY_MS).toISOString().slice(0, 10);

interface OrgOption {
  code: string;
  name: string;
  committeeCode?: string;
  sortOrder?: number;
}

function useOrgOptions(enabled: boolean) {
  const [committees, setCommittees] = useState<OrgOption[]>([]);
  const [departments, setDepartments] = useState<OrgOption[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const sort = (a: OrgOption, b: OrgOption) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.code.localeCompare(b.code);
    getDocs(collection(firestore, "committees"))
      .then((s) => setCommittees(s.docs.map((d) => d.data() as OrgOption).sort(sort)))
      .catch(() => setCommittees([]));
    getDocs(collection(firestore, "departments"))
      .then((s) => setDepartments(s.docs.map((d) => d.data() as OrgOption).sort(sort)))
      .catch(() => setDepartments([]));
  }, [enabled]);
  return { committees, departments };
}

export default function HistoryPage() {
  const { account } = useSession();
  const all = account?.accountType === "finance" || account?.accountType === "admin";
  return (
    <StaffLayout>
      <main className="page">
        <PageTitle>{all ? "청구서 검색" : "청구 이력"}</PageTitle>
        {account && (all ? <AllClaimsSearch /> : <MyHistory accountId={account.accountId} />)}
      </main>
    </StaffLayout>
  );
}

function StatusSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="field">
      <label htmlFor="wf-status">상태</label>
      <select id="wf-status" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">전체</option>
        {CLAIM_STATUSES.map((s) => (
          <option key={s} value={s}>{STATUS_LABEL[s]}</option>
        ))}
      </select>
    </div>
  );
}

function MyHistory({ accountId }: { accountId: string }) {
  const [params, setParams] = useSearchParams();
  const status = params.get("status") as ClaimStatus | null;
  const spec: ListSpec = { kind: "viewer", accountId };
  const { items, loading, error } = useClaimList(spec, 200);
  const shown = status ? items.filter((c) => c.status === status) : items;
  return (
    <Stack>
      <FilterGrid>
        <StatusSelect value={status ?? ""} onChange={(v) => setParams(v ? { status: v } : {})} />
      </FilterGrid>
      <p className="muted">내 부서·위원회와 내가 결재한 청구서가 보입니다 (최근 200건).</p>
      <ClaimList withDate items={shown} loading={loading} error={error} empty="청구서가 없습니다." />
    </Stack>
  );
}

function AllClaimsSearch() {
  const [params, setParams] = useSearchParams();
  const status = (params.get("status") ?? "") as ClaimStatus | "";
  const committee = params.get("committee") ?? "";
  const dept = params.get("dept") ?? "";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const { committees, departments } = useOrgOptions(true);

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };

  const search: ClaimSearch = useMemo(() => {
    const fromMs = from ? pacificDayStartMs(from) : undefined;
    // "to" is inclusive: up to the start of the next Pacific day.
    const toMs = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? pacificDayStartMs(nextDate(to)) : undefined;
    return {
      ...(status ? { status } : {}),
      ...(dept ? { departmentCode: dept } : committee ? { committeeCode: committee } : {}),
      ...(fromMs !== undefined ? { fromMs } : {}),
      ...(toMs !== undefined ? { toMs } : {}),
    };
  }, [status, committee, dept, from, to]);
  const { items, loading, error, hasMore, loadMore } = useClaimSearch(search, 50);
  const deptOptions = departments.filter((d) => !committee || d.committeeCode === committee);
  const badRange = !!from && !!to && from > to;

  return (
    <Stack>
      <div className="card">
        <FilterGrid
          actions={<button className="btn ghost" onClick={() => setParams({}, { replace: true })}>조건 지우기</button>}
        >
          <StatusSelect value={status} onChange={(v) => set({ status: v })} />
          <GridPair>
            <div className="field">
              <label htmlFor="wf-from">제출일 (부터)</label>
              <input id="wf-from" type="date" value={from} onChange={(e) => set({ from: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="wf-to">제출일 (까지)</label>
              <input id="wf-to" type="date" value={to} onChange={(e) => set({ to: e.target.value })} />
            </div>
          </GridPair>
          <div className="field">
            <label htmlFor="wf-committee">위원회</label>
            <select id="wf-committee" value={committee} onChange={(e) => set({ committee: e.target.value, dept: "" })}>
              <option value="">전체</option>
              {committees.map((c) => (
                <option key={c.code} value={c.code}>{c.code}. {c.name}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="wf-dept">부서</label>
            <select
              id="wf-dept"
              value={dept}
              onChange={(e) => {
                const d = departments.find((x) => x.code === e.target.value);
                set({ dept: e.target.value, ...(d?.committeeCode ? { committee: d.committeeCode } : {}) });
              }}
            >
              <option value="">전체</option>
              {deptOptions.map((d) => (
                <option key={d.code} value={d.code}>{d.code} {d.name}</option>
              ))}
            </select>
          </div>
        </FilterGrid>
        {badRange && <p className="error">시작일이 끝 날짜보다 늦습니다.</p>}
      </div>
      <ClaimList withDate items={items} loading={loading && items.length === 0} error={error} empty="조건에 맞는 청구서가 없습니다." />
      <div className="row">
        <span className="muted">{items.length}건 표시</span>
        <span className="spacer" />
        {hasMore && (
          <button className="btn" disabled={loading} onClick={loadMore}>
            {loading ? "불러오는 중…" : "더 보기"}
          </button>
        )}
      </div>
    </Stack>
  );
}
