// Loads the code tree once and lets pages reload after a change.
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../lib/api";
import { listCodes } from "./api";
import type { CodeTree } from "./types";

export function useCodeTree() {
  const [tree, setTree] = useState<CodeTree | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setTree(await listCodes());
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "목록을 불러오지 못했습니다.");
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { tree, error, reload };
}

export function messageOf(e: unknown): string {
  return e instanceof ApiError ? e.message : "오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.";
}
