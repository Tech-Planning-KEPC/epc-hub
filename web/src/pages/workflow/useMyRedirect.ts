// 9.14.1: for a dept account whose department is redirected (임시 위임 or 빈자리), the redirect in effect.
// The original holder can view the department's claims but not approve/reject them ("처리 대기 (위임 중)").
import { useEffect, useState } from "react";
import { call } from "../../lib/api";
import type { MyAccount } from "../../lib/session";

export interface MyRedirect {
  departmentName: string;
  toDeptName: string;
  kind: "vacancy" | "delegation";
  endsOn: string | null;
  pendingOnMe: number;
}

/** null while loading, when not a dept account, or when there is no redirect. */
export function useMyRedirect(me: MyAccount | null, refreshKey?: unknown): MyRedirect | null {
  const [r, setR] = useState<MyRedirect | null>(null);
  const isDept = me?.accountType === "dept";
  useEffect(() => {
    if (!isDept) {
      setR(null);
      return;
    }
    let live = true;
    call<{ redirect: MyRedirect | null }>("getMyRedirectStatus", {})
      .then((x) => live && setR(x.redirect))
      .catch(() => live && setR(null));
    return () => {
      live = false;
    };
  }, [isDept, me?.accountId, refreshKey]);
  return r;
}

/** Text of the queue banner: "리다이렉트 중: △△부 부장이 처리합니다(끝나는 날)". */
export const myRedirectText = (r: MyRedirect) => `리다이렉트 중: ${r.toDeptName} 부장이 처리합니다${r.endsOn ? `(${r.endsOn}까지)` : ""}`;
