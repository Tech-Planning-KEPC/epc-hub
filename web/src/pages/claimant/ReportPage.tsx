// Problem reports (§8.4.1) have their own email verification and draft purpose.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation } from "react-router-dom";
import { OPS_EMAIL_DEFAULT } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { ApiError, call } from "../../lib/api";
import { useT } from "../../i18n";
import { AppHeader, Button, Field, LinkButton, Notice, PageTitle, Stack } from "../../ui";
import { EmailVerify, type EmailVerifiedResult } from "./components/EmailVerify";
import { createDraftPreparer, ensureAnonymous, newPrepareRequestId, type DraftPreparer, type PrepState } from "./lib/anon";

function diagnosticInfo(fromHome: boolean) {
  const agent = navigator.userAgent.toLowerCase();
  const ios = /iphone|ipad|ipod/.test(agent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const browser = agent.includes("kakaotalk") ? "kakaotalk"
    : agent.includes("samsungbrowser") ? "samsung"
    : /edg/.test(agent) ? "edge"
    : /firefox|fxios/.test(agent) ? "firefox"
    : /chrome|crios/.test(agent) ? "chrome"
    : agent.includes("safari") ? "safari" : "other";
  const os = ios ? "ios" : agent.includes("android") ? "android"
    : agent.includes("windows") ? "windows" : agent.includes("mac") ? "mac" : "other";
  const viewport = window.innerWidth;
  const width = viewport < 360 ? "<360" : viewport < 640 ? "360-639" : viewport < 1024 ? "640-1023" : ">=1024";
  return { screen: fromHome ? "home" : "unknown", browser, os, width, version: __APP_BUILD_NUMBER__ };
}

function normalizeReportText(value: string) {
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}

export default function ReportPage() {
  const t = useT();
  const { state } = useLocation();
  const [attempt, setAttempt] = useState(0);
  const [prep, setPrep] = useState<PrepState>({ phase: "preparing", draftId: null });
  const prepare = useRef<DraftPreparer | null>(null);
  const submitting = useRef(false);
  const [verified, setVerified] = useState<EmailVerifiedResult | null>(null);
  const [text, setText] = useState("");
  const [withDevice, setWithDevice] = useState(false);
  const [reportNumber, setReportNumber] = useState<string | null>(null);
  const [error, setError] = useState<"send" | "limit" | "length" | "expired" | "reset" | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const preparer = createDraftPreparer({
      requestId: newPrepareRequestId(),
      prepare: async (prepareRequestId) => {
        await ensureAnonymous();
        const result = await call<{ draftId: string }>("createDraft", { kind: "report", prepareRequestId });
        return result.draftId;
      },
      onState: setPrep,
    });
    prepare.current = preparer;
    preparer.start();
    return () => preparer.dispose();
  }, [attempt]);

  async function changeAddress() {
    if (!prep.draftId || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await call("resetProblemReportEmail", { draftId: prep.draftId });
      setVerified(null);
      setWithDevice(false);
      setPrep({ phase: "preparing", draftId: null });
      setAttempt((n) => n + 1);
    } catch {
      setError("reset");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const body = normalizeReportText(text);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!verified || !prep.draftId || submitting.current || reportNumber) return;
    if (body.length < 10 || body.length > 2000) {
      setError("length");
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const device = withDevice ? diagnosticInfo(state?.fromHome === true) : undefined;
      const result = await call<{ reportNumber: string }>("submitProblemReport", { draftId: prep.draftId, text: body, device });
      setReportNumber(result.reportNumber);
      setText("");
      setWithDevice(false);
      setVerified(null);
    } catch (e) {
      const reason = e instanceof ApiError ? e.reason : null;
      setError(reason === "problem_report_rate_limited" ? "limit"
        : reason === "email_not_verified" || reason === "draft_expired" || reason === "draft_not_found" ? "expired"
        : reason === "problem_report_length" ? "length" : "send");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const prepFailed = prep.phase === "error" || prep.phase === "stalled";
  const address = <a href={`mailto:${OPS_EMAIL_DEFAULT}`}>{OPS_EMAIL_DEFAULT}</a>;

  return (
    <>
      <AppHeader linkTo={PATHS.home} />
      <main className="page narrow claimant-page">
        <PageTitle>{t("report.title")}</PageTitle>
        {reportNumber ? (
          <Stack className="card">
            <Notice tone="success" live>{t("report.received", { number: reportNumber })}</Notice>
            <LinkButton variant="primary" to={PATHS.home}>{t("report.home")}</LinkButton>
          </Stack>
        ) : prep.phase === "staff" ? (
          <Notice tone="info">{t("report.staffFallback")} {address}</Notice>
        ) : verified ? (
          <Stack className="card">
            <form className="stack" onSubmit={(e) => void submit(e)}>
              <Field label={t("report.sender")}>
                <input type="email" value={verified.email} readOnly />
              </Field>
              <Button variant="text" onClick={() => void changeAddress()} disabled={busy}>{t("report.changeEmail")}</Button>
              <Field label={t("report.body")} hint={t("report.privacy")} required error={error === "length" ? t("report.length") : undefined}>
                <textarea rows={6} maxLength={2000} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
              </Field>
              <Stack gap="field">
                <label className="row">
                  <input type="checkbox" checked={withDevice} disabled={busy} aria-describedby="problem-report-device" onChange={(e) => setWithDevice(e.target.checked)} />
                  <span>{t("report.device")}</span>
                </label>
                <p id="problem-report-device" className="ui-field-hint">{t("report.deviceFields")}</p>
              </Stack>
              <p className="muted">{t("report.retention")}</p>
              {error && error !== "length" && (
                <Notice tone="error" live>{t(error === "expired" ? "report.expired"
                  : error === "limit" ? "report.limit"
                  : error === "reset" ? "report.resetFailed" : "report.sendFailed")}</Notice>
              )}
              <Button type="submit" variant="primary" disabled={body.length < 10 || error === "expired" || error === "reset"} busy={busy}>{t("report.submit")}</Button>
            </form>
          </Stack>
        ) : (
          <Stack>
            <EmailVerify
              key={attempt}
              mode="report"
              draftId={prep.draftId}
              onVerified={setVerified}
              status={prep.phase === "slow" || prepFailed ? (
                <Notice tone={prepFailed ? "warn" : "info"} live>
                  {t(prepFailed ? "report.prepareFailed" : "report.preparing")}
                  {prepFailed && <Button variant="text" onClick={() => prepare.current?.start()}>{t("c.retry")}</Button>}
                </Notice>
              ) : null}
            />
            <p>{t("report.mailFallbackBefore")}{address}{t("report.mailFallbackAfter")}</p>
          </Stack>
        )}
      </main>
    </>
  );
}
