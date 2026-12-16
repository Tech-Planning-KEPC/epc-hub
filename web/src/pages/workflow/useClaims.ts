// Firestore reads for the workflow screens. Only queries the rules allow (10.2): currentAssigneeIds / viewerIds
// array-contains me, or status conditions for finance/admin.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  collection,
  doc,
  getDocs,
  limit as qLimit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  Timestamp,
  where,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from "firebase/firestore";
import { firestore } from "../../lib/firebaseFirestore";
import type { ClaimStatus } from "@shared/constants";
import type { WorkflowClaim } from "./format";
import { useOptionalSession } from "../../lib/session";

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
  // 9.10.2 E 2: a refused staff subscription veils the screen and asks the server (logout or reopen).
  const session = useOptionalSession();
  const reportDenied = useRef(session?.reportDenied);
  reportDenied.current = session?.reportDenied;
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
      (e) => {
        setError("목록을 불러오지 못했습니다.");
        setLoading(false);
        if (e.code === "permission-denied") reportDenied.current?.();
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, max, session?.subEpoch]);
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

// ---------- finance/admin search (8.2 전체 청구서 검색: 상태·기간·위원회·부서) ----------

export interface ClaimSearch {
  status?: ClaimStatus;
  committeeCode?: string;
  departmentCode?: string;
  /** submittedAt >= fromMs */
  fromMs?: number;
  /** submittedAt < toMs */
  toMs?: number;
}

/**
 * Paged search over all claims (finance/admin only; rules allow them any claims query). Pages are fetched with
 * startAfter on submittedAt (newest first) so every claim is reachable, not only the newest N.
 */
export function useClaimSearch(search: ClaimSearch | null, pageSize = 50) {
  const [items, setItems] = useState<WorkflowClaim[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const last = useRef<QueryDocumentSnapshot | null>(null);
  const gen = useRef(0);
  const key = search ? JSON.stringify(search) : "";

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (!search) return;
      const my = reset ? ++gen.current : gen.current;
      if (reset) last.current = null;
      setLoading(true);
      setError(null);
      const cons: QueryConstraint[] = [];
      if (search.status) cons.push(where("status", "==", search.status));
      // A department implies its committee, so only the narrower filter is sent (fewer composite indexes).
      if (search.departmentCode) cons.push(where("departmentCode", "==", search.departmentCode));
      else if (search.committeeCode) cons.push(where("committeeCode", "==", search.committeeCode));
      if (search.fromMs !== undefined) cons.push(where("submittedAt", ">=", Timestamp.fromMillis(search.fromMs)));
      if (search.toMs !== undefined) cons.push(where("submittedAt", "<", Timestamp.fromMillis(search.toMs)));
      cons.push(orderBy("submittedAt", "desc"));
      if (!reset && last.current) cons.push(startAfter(last.current));
      cons.push(qLimit(pageSize));
      try {
        const snap = await getDocs(query(collection(firestore, "claims"), ...cons));
        if (my !== gen.current) return; // a newer search started
        const page = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<WorkflowClaim, "id">) }));
        last.current = snap.docs[snap.docs.length - 1] ?? last.current;
        setItems((prev) => (reset ? page : [...prev, ...page]));
        setHasMore(snap.docs.length === pageSize);
      } catch {
        if (my !== gen.current) return;
        setError("목록을 불러오지 못했습니다.");
      } finally {
        if (my === gen.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, pageSize],
  );

  useEffect(() => {
    if (!search) {
      setItems([]);
      setHasMore(false);
      return;
    }
    void fetchPage(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchPage]);

  return { items, loading, error, hasMore, loadMore: () => void fetchPage(false), reload: () => void fetchPage(true) };
}

/** Start of a Pacific calendar day (YYYY-MM-DD) in epoch ms; the church's dates are Pacific (DST-aware). */
export function pacificDayStartMs(date: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  for (const offsetH of [7, 8]) {
    const t = Date.UTC(y, mo - 1, d, offsetH);
    const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    if (`${parts.year}-${parts.month}-${parts.day}` === date && Number(parts.hour) === 0) return t;
  }
  return Date.UTC(y, mo - 1, d, 8);
}
