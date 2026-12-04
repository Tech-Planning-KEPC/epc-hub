import { useEffect, useRef, useState } from "react";
import { signInAnonymously } from "firebase/auth";
import { staffAuth } from "../../lib/firebase";
import { Button, Notice } from "../../ui";

/** Registering and resetting use the existing account app. Warn before replacing a staff login. */
export function useAnonymousAccountSession() {
  const [status, setStatus] = useState<"loading" | "warn" | "ready" | "error">("loading");
  const transition = useRef<Promise<unknown> | undefined>(undefined);
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    let active = true;
    setStatus("loading");
    void (async () => {
      try {
        await staffAuth().authStateReady();
        if (!active) return;
        const user = staffAuth().currentUser;
        if (user && !user.isAnonymous && !allowed) {
          setStatus("warn");
          return;
        }
        if (!user?.isAnonymous) {
          transition.current ??= signInAnonymously(staffAuth()).finally(() => { transition.current = undefined; });
          await transition.current;
        }
        if (active) setStatus("ready");
      } catch {
        if (active) setStatus("error");
      }
    })();
    return () => { active = false; };
  }, [allowed]);

  return {
    ready: status === "ready",
    notice: status === "warn" ? (
      <Notice tone="warn" live>
        <p>계속하면 이 브라우저의 다른 탭에서도 직책 계정이 로그아웃됩니다.</p>
        <Button type="button" variant="secondary" onClick={() => setAllowed(true)}>로그아웃하고 계속하기</Button>
      </Notice>
    ) : status === "error" ? <Notice tone="error" live>잠시 뒤 새로고침하고 다시 시도해 주세요.</Notice> : null,
  };
}
