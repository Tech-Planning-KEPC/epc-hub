// 9.10.2 A "기억 상태 안내": one status line under the staff top bar (role="status"). A tiny store so the remember
// logic (outside React) can set it and StaffLayout can show it.
import { useSyncExternalStore } from "react";

export interface RememberNotice {
  text: string;
  /** "기억 확인 중": stays until the result is known. */
  checking?: boolean;
  /** Failure confirmed: offer [다시 시도] (D1 again; re-auth first when the login is older than 5 minutes). */
  retry?: boolean;
}

let current: RememberNotice | null = null;
const subs = new Set<() => void>();

export function setRememberNotice(n: RememberNotice | null) {
  current = n;
  subs.forEach((f) => f());
}

export const getRememberNotice = () => current;

export function useRememberNotice(): RememberNotice | null {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => current,
    () => null,
  );
}
