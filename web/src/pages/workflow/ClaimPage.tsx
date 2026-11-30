// /app/claims/:claimId — claim detail. Computers show the queue list on the left (3.1).
import { Link, useParams } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { ClaimDetail } from "./ClaimDetail";
import { QueueList } from "./QueuePage";
import { useClaim } from "./useClaims";

export default function ClaimPage() {
  const { claimId } = useParams();
  const { account } = useSession();
  const { claim, state } = useClaim(claimId);
  return (
    <StaffLayout>
      <main className="page">
        <div className="split">
          <aside className="wf-side-list">
            <QueueList activeId={claimId} />
          </aside>
          <section className="wf-detail-pane">
            <Link className="btn ghost only-narrow no-print" to={PATHS.approverQueue}>← 결재 대기 목록</Link>
            {state === "loading" && <p className="muted">불러오는 중…</p>}
            {state === "missing" && <p className="error">청구서를 찾을 수 없습니다.</p>}
            {state === "denied" && (
              <p className="error">
                이 청구서의 현재 내용을 볼 권한이 없습니다. 다시 제출되며 부서가 바뀐 청구는 내가 관여한 회차만 볼 수 있습니다.
              </p>
            )}
            {state === "ok" && claim && account && <ClaimDetail claim={claim} me={account} />}
          </section>
        </div>
      </main>
    </StaffLayout>
  );
}
