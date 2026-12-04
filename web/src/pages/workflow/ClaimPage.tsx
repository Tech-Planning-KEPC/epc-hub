// /app/claims/:claimId — claim detail. Computers show the queue list on the left (3.1).
import { useParams } from "react-router-dom";
import { LinkButton, Notice, Skeleton } from "../../ui";
import { PATHS } from "@shared/urls";
import { StaffLayout } from "../../components/StaffLayout";
import { useSession } from "../../lib/session";
import { ClaimDetail } from "./ClaimDetail";
import { QueueList } from "./QueuePage";
import { useClaim } from "./useClaims";

export default function ClaimPage() {
  const { claimId } = useParams();
  const { account, user } = useSession();
  const { claim, state } = useClaim(claimId);
  return (
    <StaffLayout>
      <main className="page">
        <div className="split wf-split">
          <aside className="wf-side-list" aria-label="결재 대기 목록">
            <QueueList activeId={claimId} />
          </aside>
          <section className="wf-detail-pane">
            <LinkButton variant="text" className="only-narrow no-print wf-back" to={PATHS.approverQueue}>← 결재 대기 목록</LinkButton>
            {state === "loading" && <Skeleton rows={4} />}
            {state === "missing" && <Notice tone="error">청구서를 찾을 수 없습니다.</Notice>}
            {state === "denied" && (
              <Notice tone="error">
                이 청구서의 현재 내용을 볼 권한이 없습니다. 다시 제출되며 부서가 바뀐 청구는 내가 관여한 회차만 볼 수 있습니다.
              </Notice>
            )}
            {state === "ok" && claim && account && <ClaimDetail key={`${claim.id}:${user?.uid}`} claim={claim} me={account} />}
          </section>
        </div>
      </main>
    </StaffLayout>
  );
}
