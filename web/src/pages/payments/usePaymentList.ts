import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ApiError, call } from "../../lib/api";

export function usePaymentList<Key extends string, Row>(name: string, key: Key, refreshKey: unknown) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const result = await call<Record<Key, Row[]>>(name, {});
      if (request !== latest.current) return null;
      setRows(result[key]);
      return result[key];
    } catch (error) {
      if (request === latest.current) {
        setError(error instanceof ApiError ? error.message : "목록을 불러오지 못했습니다.");
      }
      return null;
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [name, key]);

  useLayoutEffect(() => {
    void load();
    return () => { latest.current++; };
  }, [load, refreshKey]);
  return { rows, loading, error, load };
}

const uncertainCodes = new Set(["aborted", "cancelled", "data-loss", "deadline-exceeded", "internal", "unavailable", "unknown"]);

export function paymentOutcomeUnknown(error: unknown) {
  return !(error instanceof ApiError) || uncertainCodes.has(error.code.replace(/^functions\//, ""));
}
