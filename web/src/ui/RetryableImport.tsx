import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { useT } from "../i18n";
import { Button } from "./Button";
import { Notice } from "./Notice";
import { Skeleton } from "./Spinner";

/** Retry loading a screen without dropping the URL fragment or in-memory state. */
export function RetryableImport({
  load,
  fallback = <main className="page narrow"><Skeleton rows={3} /></main>,
  tokenRoute = false,
}: {
  load: () => Promise<{ default: ComponentType }>;
  fallback?: ReactNode;
  tokenRoute?: boolean;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [confirmReload, setConfirmReload] = useState(false);
  const [page, setPage] = useState<{ load: typeof load; Component: ComponentType | null } | null>(null);

  useEffect(() => {
    let active = true;
    load().then(
      ({ default: Component }) => { if (active) setPage({ load, Component }); },
      () => { if (active) setPage({ load, Component: null }); },
    );
    return () => { active = false; };
  }, [load, attempt]);

  if (!page || page.load !== load) return fallback;
  const { Component } = page;
  if (Component) return <Component />;
  const tokenAlreadyRemoved = tokenRoute && !window.location.hash;
  return (
    <main className="page narrow">
      <Notice tone="error" live>
        <p>{t("module.failed")}</p>
        {confirmReload && <p role="alert">{t(tokenAlreadyRemoved ? "module.tokenRecovery" : "module.newRecovery")}</p>}
        <Button onClick={() => { setPage(null); setAttempt(attempt + 1); }}>{t("c.retry")}</Button>{" "}
        <Button variant="text" onClick={() => confirmReload ? window.location.reload() : setConfirmReload(true)}>{t("module.reload")}</Button>
      </Notice>
    </main>
  );
}

/** Stable loader used as the element for routes whose screens are only needed when opened. */
export function deferredPage(load: () => Promise<{ default: ComponentType }>, tokenRoute = false) {
  return <RetryableImport load={load} tokenRoute={tokenRoute} />;
}
