// Claimant deposit page (/claim/deposit#t=<deposit token>), design 8.1 and 10.3:
// opening the link changes nothing; [입금 완료] + a confirmation Sheet sends a POST through the callable.
// Layout 8.3.4 ⑧: one check-info card + the fixed [입금 완료] bar.
// The token is read from the URL fragment and removed from the address bar right away.
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../claimant/lib/api";
import { formatDate, useT } from "../../i18n";
import { errorMessage } from "../../i18n/errors";
import { AppHeader, BottomBar, Button, LinkButton, Notice, PageTitle, Section, Sheet, Skeleton } from "../../ui";
import type { DepositInfo } from "./types";
import "../claimant/view.css";

function parseToken(hash: string): string | null {
  const m = /(?:^#|&)t=([^&]+)/.exec(hash);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

// Token per navigation (keyed by the router location key), not per page load: a second deposit link opened in
// the same tab without a reload is a new navigation with its own #t. The map keeps the value across React
// StrictMode double renders after the fragment has already been removed from the address bar.
const tokenByNav = new Map<string, string | null>();

function tokenFor(navKey: string, hash: string): string | null {
  const fresh = parseToken(hash);
  if (fresh !== null) {
    tokenByNav.set(navKey, fresh);
    // Remove the token from the address bar; keep history.state so the router's location key stays the same.
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    return fresh;
  }
  return tokenByNav.get(navKey) ?? null;
}

export default function ClaimDepositPage() {
  const location = useLocation();
  const navKey = location.key;
  // Read the live fragment (the router's copy still holds the token after our replaceState); recompute on every
  // navigation or fragment change.
  const token = useMemo(() => tokenFor(navKey, window.location.hash), [navKey, location.hash]);
  return <DepositView key={`${navKey}:${token ?? ""}`} token={token} />;
}

function DepositView({ token }: { token: string | null }) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [info, setInfo] = useState<DepositInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (!token) return;
    call<DepositInfo>("getDepositInfo", { token })
      .then(setInfo)
      .catch((e) => setError(errorMessage(tRef.current, e, "dep.loadFail")));
  }, [token]);

  async function confirm() {
    if (!token || !info) return;
    setBusy(true);
    setError(null);
    try {
      await call("confirmDeposit", { token });
      setDone(true);
      setInfo({ ...info, status: "deposited" });
    } catch (e) {
      setError(errorMessage(t, e, "dep.fail"));
      if (e instanceof ApiError && e.reason === "payment_void") setInfo({ ...info, status: "void" });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  if (!token) {
    return (
      <>
        <AppHeader linkTo="/" />
        <main className="page narrow claimant-page view-page">
          <PageTitle>{t("det.deposit")}</PageTitle>
          <Notice tone="warn">
            <p>{t("dep.noLink1")}</p>
            <p>{t("dep.noLink2")}</p>
          </Notice>
          <div className="view-action-buttons">
            <LinkButton variant="secondary" to="/">{t("c.home")}</LinkButton>
          </div>
        </main>
      </>
    );
  }

  return (
    <>
      <AppHeader linkTo="/" />
      <main className="page narrow claimant-page view-page">
        <PageTitle>{t("dep.title")}</PageTitle>
        {error && <Notice tone="error" live>{error}</Notice>}
        {!info && !error && <Skeleton rows={4} label={t("dep.loading")} />}
        {info && (
          <div className="view-detail">
            {info.status === "void" && (
              <Notice tone="warn" title={t("dep.voidTitle")}>
                {t("dep.voidBody")}
              </Notice>
            )}
            {info.status === "deposited" && (
              <Notice tone="success" live title={done ? t("dep.doneNow") : t("dep.doneBefore")}>
                {t("dep.noMoreMail")}
              </Notice>
            )}
            {info.status === "sent" && (
              <p className="muted view-line">
                {t("dep.sentHelp")}
              </p>
            )}
            <Section title={t("dep.info")}>
              <dl className="view-dl">
                <dt>{t("det.checkNo")}</dt>
                <dd>{info.checkNumber}</dd>
                <dt>{t("dep.amount")}</dt>
                <dd><strong>{formatCents(info.totalCents)}</strong></dd>
                <dt>{t("dep.payee")}</dt>
                <dd>{info.payeeName}</dd>
                <dt>{t("dep.how")}</dt>
                <dd>{info.delivery === "mail" ? t("det.mail") : t("det.pickedUp")}</dd>
                <dt>{t("dep.issued")}</dt>
                <dd>{formatDate(t.lang, info.issuedDate)}</dd>
              </dl>
              <hr className="ui-divider" />
              <h3 className="view-subtitle">{t("dep.included")}</h3>
              <ul className="view-claims">
                {info.claims.map((c) => (
                  <li key={c.claimNo}>
                    <span className="view-deposit-claim">
                      <span>{c.claimNo}</span>
                      <span className="muted">{c.departmentName}</span>
                    </span>
                    <strong>{formatCents(c.totalCents)}</strong>
                  </li>
                ))}
              </ul>
            </Section>
            {info.status === "sent" && (
              <BottomBar summary={<>{t("det.check", { no: info.checkNumber })} · <strong>{formatCents(info.totalCents)}</strong></>}>
                <Button variant="primary" busy={busy} onClick={() => setAsking(true)}>{t("det.deposit")}</Button>
              </BottomBar>
            )}
          </div>
        )}
        <Sheet
          open={asking}
          title={t("dep.ask")}
          confirmLabel={t("kit.confirm")}
          busy={busy}
          onConfirm={() => void confirm()}
          onCancel={() => setAsking(false)}
        >
          {info && <p>{t("dep.askBody", { no: info.checkNumber, amount: formatCents(info.totalCents) })}</p>}
        </Sheet>
      </main>
    </>
  );
}
