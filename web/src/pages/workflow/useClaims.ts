// Firestore reads for the workflow screens. Only queries the rules allow (10.2): currentAssigneeIds / viewerIds
// array-contains me, or status conditions for finance/admin.
import { useEffect, useState } from "react";
import {
  collection,
  doc,
  limit as qLimit,
  onSnapshot,
  orderBy,
  query,
  where,
  type QueryConstraint,
} from "firebase/firestore";
import { firestore } from "../../lib/firebase";
import type { ClaimStatus } from "@shared/constants";
import type { WorkflowClaim } from "./format";

export type ListSpec =
  | { kind: "assigned"; accountId: string }
  | { kind: "viewer"; accountId: string }
  | { kind: "status"; status: ClaimStatus }
  | { kind: "all" };

const specKey = (s: ListSpec | null) => (s ? JSON.stringify(s) : "");

export function useClaimList(spec: ListSpec | null, max = 100) {
  const [items, setItems] = useState<WorkflowClaim[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const key = specKey(spec);
  useEffect(() => {
    if (!spec) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const cons: QueryConstraint[] = [];
    if (spec.kind === "assigned") cons.push(where("currentAssigneeIds", "array-contains", spec.accountId));
    if (spec.kind === "viewer") cons.push(where("viewerIds", "array-contains", spec.accountId));
    if (spec.kind === "status") cons.push(where("status", "==", spec.status));
    cons.push(orderBy("submittedAt", "desc"), qLimit(max));
    return onSnapshot(
      query(collection(firestore, "claims"), ...cons),
      (snap) => {
        setItems(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<WorkflowClaim, "id">) })));
        setError(null);
        setLoading(false);
      },
      () => {
        setError("목록을 불러오지 못했습니다.");
        setLoading(false);
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, max]);
  return { items, loading, error };
}

export function useClaim(claimId: string | undefined) {
  const [claim, setClaim] = useState<WorkflowClaim | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "missing" | "denied">("loading");
  useEffect(() => {
    if (!claimId) return;
    setState("loading");
    return onSnapshot(
      doc(firestore, "claims", claimId),
      (snap) => {
        if (!snap.exists()) {
          setClaim(null);
          setState("missing");
          return;
        }
        setClaim({ id: snap.id, ...(snap.data() as Omit<WorkflowClaim, "id">) });
        setState("ok");
      },
      () => setState("denied"),
    );
  }, [claimId]);
  return { claim, state };
}
