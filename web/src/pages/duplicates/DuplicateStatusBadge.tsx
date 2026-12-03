// Small status badge for other pages (claim detail, finance lists): reference-candidate scan state of the
// current round, exception requests, and — for finance/admin, who may read duplicateReview (10.2) — how many
// exception receipts are confirmed. Approvers (dept/chair) see only scan state and the exception count.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { doc, getDoc } from "firebase/firestore";
import type { Claim } from "@shared/types";
import { PATHS } from "@shared/urls";
import { firestore } from "../../lib/firebaseFirestore";
import { useSession } from "../../lib/session";
import { SCAN_TEXT } from "./types";

type ClaimLike = Pick<Claim, "round" | "entries" | "duplicateScan"> & Partial<Pick<Claim, "status">>;

export function DuplicateStatusBadge({ claimId, claim }: { claimId: string; claim: ClaimLike }) {
  const { account } = useSession();
  const canReview = account?.accountType === "finance" || account?.accountType === "admin";
  const exceptions = claim.entries.filter((e) => !!e.duplicateException).map((e) => e.receiptId);
  const [confirmed, setConfirmed] = useState<number | null>(null);

  useEffect(() => {
    if (!canReview || !exceptions.length) return;
    let alive = true;
    getDoc(doc(firestore, `claims/${claimId}/finance/duplicateReview`))
      .then((s) => {
        const confs = (s.data()?.confirmations ?? {})[String(claim.round)] ?? {};
        if (alive) setConfirmed(exceptions.filter((id) => !!confs[id]).length);
      })
      .catch(() => alive && setConfirmed(null));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claimId, claim.round, canReview, exceptions.join("|")]);

  const scan = claim.duplicateScan && claim.duplicateScan.round === claim.round ? claim.duplicateScan.status : "pending";
  const scanCls = scan === "done" ? "ok" : scan === "pending" ? "" : "warn";
  return (
    <span className="row" style={{ display: "inline-flex" }}>
      <span className={`badge ${scanCls}`}>{SCAN_TEXT[scan]}</span>
      {exceptions.length > 0 && (
        <span className="badge warn">
          중복 예외 요청 {exceptions.length}건
          {canReview && confirmed !== null ? ` · 확인 ${confirmed}/${exceptions.length}` : ""}
        </span>
      )}
      {account?.accountType === "finance" && (
        <Link to={PATHS.financeDuplicates(claimId)} className="btn ghost">
          중복 비교
        </Link>
      )}
    </span>
  );
}

export default DuplicateStatusBadge;
