// Claim list items for the queue and history screens.
import { Link } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { STATUS_BADGE, STATUS_LABEL, fmtDate, formatCents, redirectBadge, type WorkflowClaim } from "./format";

export function ClaimList({
  items,
  activeId,
  empty,
  loading,
  error,
}: {
  items: WorkflowClaim[];
  activeId?: string;
  empty: string;
  loading?: boolean;
  error?: string | null;
}) {
  if (loading) return <p className="muted">불러오는 중…</p>;
  if (error) return <p className="error">{error}</p>;
  if (!items.length) return <p className="muted">{empty}</p>;
  return (
    <div className="card wf-list" style={{ padding: 0 }}>
      {items.map((c) => {
        const redirect = redirectBadge(c);
        return (
          <Link key={c.id} to={PATHS.approverClaim(c.id)} className={`list-item${c.id === activeId ? " active" : ""}`}>
            <div className="row">
              <strong>{c.claimNo}</strong>
              <span className={`badge ${STATUS_BADGE[c.status]}`}>{STATUS_LABEL[c.status]}</span>
              {c.round > 1 && <span className="badge warn">재제출 ({c.round}회차)</span>}
              {redirect && <span className="badge">{redirect}</span>}
              {c.assignee?.role === "admin_queue" && <span className="badge danger">관리자 대기열</span>}
              {/* 8.2: marker only (no previous claim number/department/amount/image in the list). */}
              {(c.duplicateWarnings ?? []).some((w) => w.kind === "own_strong" || w.kind === "own_weak") && (
                <span className="badge danger">중복 의심</span>
              )}
              <span className="spacer" />
              <strong>{formatCents(c.totalCents)}</strong>
            </div>
            <div className="muted">
              {c.committeeName} · {c.departmentName} · {c.claimant?.nameKo} · 영수증 {c.entries?.length ?? 0}장 · {fmtDate(c.submittedAt)}
            </div>
          </Link>
        );
      })}
    </div>
  );
}
