// /claim/cancel#t=<cancel token> — 청구 취소 (design.md 6.6 취소와 방치, 8.3). Email re-check by code only
// (never a remembered device), optional reason, and a destructive confirmation Sheet; opening the link changes nothing.
import { useEffect, useState } from "react";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { ApiError, call } from "../../lib/api";
import { AppHeader, BottomBar, Button, ChoiceTiles, Field, LinkButton, Notice, PageTitle, Section, Sheet, Skeleton } from "../../ui";
import { useHashToken } from "./lib/hashToken";
import { ensureAnonymous, StaffSessionError } from "./lib/anon";
import { EmailVerify } from "./components/EmailVerify";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import { RequestLinks } from "./components/RequestLinks";
import { translate, useT } from "../../i18n";
import { errorMessage } from "../../i18n/errors";
import "./view.css";

interface Start {
  draftId: string;
  maskedEmail: string;
  claimNo: string;
  round: number;
  totalCents: number;
  departmentName: string;
}

/** Reason choices. The value sent to the server is always the Korean text (staff screens are Korean). */
const REASON_KEYS = ["cancel.r1", "cancel.r2", "cancel.r3"] as const;
type ReasonChoice = string; // a Korean reason text or "other"

const CHANGED = new Set(["claim_changed", "link_revoked", "link_round_mismatch"]);

export default function ClaimCancelPage() {
  const t = useT();
  const token = useHashToken();
  const [start, setStart] = useState<Start | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [choice, setChoice] = useState<ReasonChoice | null>(null);
  const [other, setOther] = useState("");
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);

  useEffect(() => {
    if (!token) return setErr(t("cancel.noToken"));
    (async () => {
      try {
        await ensureAnonymous();
        setStart(await call<Start>("startClaimCancel", { token }));
      } catch (e) {
        setChanged(e instanceof ApiError && CHANGED.has(e.reason));
        setErr(e instanceof StaffSessionError ? "staff" : errorMessage(t, e, "c.cantOpen"));
      }
    })();
  }, [token]);

  async function cancel() {
    if (!start || !token) return;
    setBusy(true);
    setErr(null);
    try {
      const reason = choice === "other" ? other.trim() : choice ?? "";
      const result = await call<{ claimNo: string | null; status: "cancelled" }>("cancelClaim", { token, draftId: start.draftId, reason: reason || null });
      setDone(result.claimNo ?? start.claimNo);
    } catch (e) {
      setChanged(e instanceof ApiError && CHANGED.has(e.reason));
      setErr(errorMessage(t, e, "cancel.fail"));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <>
      <AppHeader linkTo="/" />
      <main className="page narrow claimant-page view-page">
        <PageTitle>{t("cancel.title")}</PageTitle>
        <KakaoNotice />
        {err === "staff" && <StaffNotice />}
        {err && err !== "staff" && (
          <>
            <Notice tone="error" live>{err}</Notice>
            {changed && <LinkButton variant="secondary" to={PATHS.claimView}>{t("view.title")}</LinkButton>}
            {!start && !changed && <RequestLinks title={t("c.newLinks")} />}
          </>
        )}
        {!start && !err && token && <Skeleton rows={2} />}

        {start && !done && !changed && (
          <div className="view-detail">
            <Section>
              <div className="view-head">
                <strong className="view-claimno">{start.claimNo}</strong>
                {start.round > 1 && <span className="ui-badge cancelled">{t("c.round", { n: start.round })}</span>}
              </div>
              <div className="muted">{start.departmentName} · {formatCents(start.totalCents)}</div>
            </Section>

            {!verified && (
              <EmailVerify mode="cancel" draftId={start.draftId} maskedEmail={start.maskedEmail} publicDevice={false} onVerified={() => setVerified(true)} />
            )}

            {verified && (
              <>
                <Section>
                  <ChoiceTiles
                    className="cancel-reasons"
                    legend={t("cancel.legend")}
                    value={choice}
                    onChange={setChoice}
                    options={[...REASON_KEYS.map((k) => ({ value: translate("ko", k), label: t(k) })), { value: "other", label: t("cancel.other") }]}
                  />
                  {choice === "other" && (
                    <Field label={t("cancel.reason")} optional>
                      <input maxLength={200} value={other} onChange={(e) => setOther(e.target.value)} placeholder={t("cancel.reasonPh")} />
                    </Field>
                  )}
                </Section>
                <BottomBar>
                  <LinkButton variant="secondary" to={PATHS.home}>{t("cancel.keep")}</LinkButton>
                  <Button variant="danger-solid" block={false} onClick={() => setAsking(true)} disabled={busy}>{t("cancel.do")}</Button>
                </BottomBar>
              </>
            )}
          </div>
        )}

        {start && (
          <Sheet
            open={asking}
            destructive
            title={t("cancel.sheetTitle", { no: start.claimNo })}
            confirmLabel={t("cancel.confirm")}
            cancelLabel={t("cancel.back")}
            busy={busy}
            onConfirm={() => void cancel()}
            onCancel={() => setAsking(false)}
          >
            <p>{t("cancel.body")}</p>
          </Sheet>
        )}

        {done && (
          <Section className="done-card" title={t("cancel.done")} role="status">
            <p>{done}</p>
            <div className="view-action-buttons">
              <LinkButton variant="secondary" to={PATHS.claimView}>{t("view.title")}</LinkButton>
              <LinkButton variant="secondary" to={PATHS.claimNew}>{t("cancel.newClaim")}</LinkButton>
            </div>
          </Section>
        )}
      </main>
    </>
  );
}
