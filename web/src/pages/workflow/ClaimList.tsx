// Claim list rows for the queue and history screens (design 8.3.4 ⑪): ListRow with the claim number + status
// badge, "부서 · 청구인 · 영수증 N장" and the amount. Rows keep the `list-item` class (E2E: a.list-item > strong).
import { PATHS } from "@shared/urls";
import { Badge, Empty, ListRow, Notice, Skeleton, StatusBadge } from "../../ui";
import { fmtDate, formatCents, redirectBadge, type WorkflowClaim } from "./format";

export function ClaimList({
  items,
  activeId,
  empty,
  loading,
  error,
  withDate,
}: {
  items: WorkflowClaim[];
  activeId?: string;
  empty: string;
  loading?: boolean;
  error?: string | null;
  /** Adds the submission date to the second line (history and search lists). */
  withDate?: boolean;
}) {
  if (loading) return <Skeleton rows={3} variant="row" />;
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!items.length) return <div className="ui-list"><Empty>{empty}</Empty></div>;
  return (
    <div className="ui-list wf-list">
      {items.map((c) => {
        const redirect = redirectBadge(c);
        return (
          <ListRow
            key={c.id}
            className="list-item"
            to={PATHS.approverClaim(c.id)}
            active={c.id === activeId}
            title={c.claimNo}
            badge={
              <>
                <StatusBadge status={c.status} />
                {c.round > 1 && <Badge tone="wait">재제출 ({c.round}회차)</Badge>}
                {redirect && <Badge tone="info">{redirect}</Badge>}
                {c.assignee?.role === "admin_queue" && <Badge tone="rejected">관리자 대기열</Badge>}
                {/* 8.2: marker only (no previous claim number/department/amount/image in the list). */}
                {(c.duplicateWarnings ?? []).some((w) => w.kind === "own_strong" || w.kind === "own_weak") && (
                  <Badge tone="rejected">중복 의심</Badge>
                )}
              </>
            }
            sub={`${c.departmentName} · ${c.claimant?.nameKo ?? ""} · 영수증 ${c.entries?.length ?? 0}장${withDate ? ` · ${fmtDate(c.submittedAt)}` : ""}`}
            amount={formatCents(c.totalCents)}
          />
        );
      })}
    </div>
  );
}
