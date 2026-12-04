import { useEffect, useRef, useState, type ContextType, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useT } from "../../../i18n";
import { AppHeader, Button, Notice, Stack } from "../../../ui";
import { observeClaimantSessionLoss, retryClaimantSession } from "../lib/firebase";
import { ClaimantLinkToken } from "../lib/hashToken";

export function ClaimantSessionBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <ClaimantSession key={pathname}>{children}</ClaimantSession>;
}

function ClaimantSession({ children }: { children: ReactNode }) {
  const link = useRef<NonNullable<ContextType<typeof ClaimantLinkToken>>>({});
  const t = useT();
  const [lost, setLost] = useState(false);
  useEffect(() => observeClaimantSessionLoss(() => setLost(true)), []);

  if (!lost) return <ClaimantLinkToken.Provider value={link.current}>{children}</ClaimantLinkToken.Provider>;
  return <>
    <AppHeader linkTo="/" />
    <main className="page narrow claimant-page">
      <Notice tone="warn" live>
        <Stack>
          <p>{t("c.sessionChanged")}</p>
          <p>{t("c.sessionRecovery")}</p>
          <Button variant="secondary" onClick={() => {
            retryClaimantSession();
            setLost(false);
          }}>{t("c.retry")}</Button>
        </Stack>
      </Notice>
    </main>
  </>;
}
