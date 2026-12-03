// 1.17 ② 보조 판정 display for the finance claim screen (6.8 상태 전이: "상대 참조와 세부 판정은 재정부에게만").
// Reads claims/{id}/finance/duplicateReview (finance/admin by rules) but shows only to finance accounts, and only the
// two display facts: "같은 영수증으로 보임" (high, judged in a mode that allows display) and "낮음"으로 통과.
import { useEffect, useState } from "react";
import { doc, getDoc } from "firebase/firestore";
import { firestore } from "../../lib/firebaseFirestore";
import { useSession } from "../../lib/session";

export interface TxnView {
  sameReceipt: boolean;
  lowPassed: boolean;
}

interface StoredRecord {
  result?: string;
  mode?: string;
  autoPassed?: boolean;
}

/** Same rule as functions/src/duplicates/txnJudge.ts txnDisplay (mode stored with the decision, never the current one). */
export function txnViewOf(r: StoredRecord | null | undefined): TxnView {
  if (!r) return { sameReceipt: false, lowPassed: false };
  return { sameReceipt: r.result === "high" && (r.mode === "warn" || r.mode === "on"), lowPassed: r.autoPassed === true };
}

export function useTxnMatch(claimId: string, round: number): Record<string, TxnView> {
  const { account } = useSession();
  const finance = account?.accountType === "finance";
  const [view, setView] = useState<Record<string, TxnView>>({});
  useEffect(() => {
    setView({});
    if (!finance) return;
    let alive = true;
    getDoc(doc(firestore, `claims/${claimId}/finance/duplicateReview`))
      .then((s) => {
        const recs = ((s.data()?.txnMatch ?? {}) as Record<string, Record<string, StoredRecord>>)[String(round)] ?? {};
        const out: Record<string, TxnView> = {};
        for (const [rid, r] of Object.entries(recs)) out[rid] = txnViewOf(r);
        if (alive) setView(out);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [claimId, round, finance]);
  return view;
}
