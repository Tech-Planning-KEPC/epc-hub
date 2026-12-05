// 개인 조회 화면 (design 8.1, 8.3.4 ⑦, 8.3.4-1 ⑦). Used for a mail link (/claim/view#t=…, source "mail") and for a
// row of 내 청구 목록 (source "list": the token was handed over in memory and never appears in the address bar).
// Opening it changes nothing. Receipt URLs are fetched on demand and never kept.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ClaimStatus } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../lib/api";
import { Badge, Button, CLAIM_STATUS_TONE, Icon, LinkButton, Notice, Section, Skeleton, Steps, stepIndexForStatus } from "../../../ui";
import { statusLabel } from "../../../ui/status";
import { formatDate, useT } from "../../../i18n";
import { errorMessage } from "../../../i18n/errors";
import { tokenHref } from "../lib/hashToken";
import { eventText, fmtTime } from "../lib/labels";
import { anyDeviceSecrets, forgetDeviceSecret } from "../lib/local";
import { isExpired, msLeft, stepsLabel } from "./model";

export interface MyClaim {
  claimId: string;
  claimNo: string;
  status: ClaimStatus;
  round: number;
  committeeName: string;
  departmentName: string;
  totalCents: number;
  entries: {
    receiptId: string;
    receiptDate: string;
    merchant: string | null;
    noMerchant: boolean;
    receiptAmountCents: number;
    claimedCents: number;
    partialReason: string | null;
    allocations: { itemCode: string; itemName: string; description: string; amountCents: number }[];
    files: { fileId: string; contentType: string | null; pages: number | null }[];
  }[];
  claimant: { nameKo: string; nameEn: string; email: string; delivery: string };
  effectivePayee: { nameEn: string; delivery: string };
  effectiveAddress: { line1: string; line2?: string; city: string; state: string; zip: string } | null;
  restored?: { reason: string } | null;
  rejection: { stage: string; reason: string; at: number } | null;
  cancelled: { byClaimant: boolean; reason: string | null; at: number | null } | null;
  timeline: { type: string; round: number; stage: string | null; at: number | null; name: string | null; reason: string | null }[];
  payment: { checkNumber: string; issuedDate: string; status: string; delivery: string | null } | null;
  /** Set only for a list-origin token: when the list and everything opened from it expire (ms). */
  listExpiresAt?: number | null;
  actions: { canRevise: boolean; lastChance: boolean; roundsLeft: number; editToken: string | null; cancelToken: string | null; depositToken: string | null };
}

/** Status badge that also carries the legacy `.badge` class (E2E: `.badge` with "완료"). */
export function ClaimBadge({ status }: { status: ClaimStatus }) {
  const t = useT();
  return <span className={`ui-badge badge ${CLAIM_STATUS_TONE[status] ?? "cancelled"}`}>{status === "deposited" ? t("det.deposited") : statusLabel(t, status)}</span>;
}

/** Reasons that mean the list-origin token ran out (or the list was replaced). */
const LIST_GONE = new Set(["lookup_expired", "link_invalid"]);

interface Props {
  token: string;
  source: "mail" | "list";
  /** List origin: "← 목록". */
  onBack?: () => void;
  /** List origin: the list's time is up (the page clears everything and shows the 만료 안내). */
  onListExpired?: () => void;
  onLinkRevoked?: () => void;
  /** List origin: the list's expiry, known before the detail loads. */
  listExpiresAt?: number;
  /** Mail origin: rendered under an error (e.g. [이메일로 링크 받기]). */
  errorExtra?: ReactNode;
}

export function ClaimDetail({ token, source, onBack, onListExpired, onLinkRevoked, listExpiresAt, errorExtra }: Props) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [claim, setClaim] = useState<MyClaim | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [hasDevice] = useState(() => anyDeviceSecrets().length > 0);
  const alive = useRef(true);
  const expiredRef = useRef(onListExpired);
  expiredRef.current = onListExpired;
  const refreshRef = useRef(onLinkRevoked);
  refreshRef.current = onLinkRevoked;

  const expiry = source === "list" ? (claim?.listExpiresAt ?? listExpiresAt ?? null) : null;

  useEffect(() => {
    alive.current = true;
    let active = true;
    call<MyClaim>("getMyClaim", { token })
      .then((c) => {
        if (!active) return;
        if (source === "list" && isExpired(c.listExpiresAt ?? listExpiresAt)) return expiredRef.current?.();
        setClaim(c);
      })
      .catch((e) => {
        if (!active) return;
        if (source === "list" && e instanceof ApiError) {
          if (LIST_GONE.has(e.reason)) return expiredRef.current?.();
          if (e.reason === "link_revoked") return refreshRef.current?.();
        }
        setErr(errorMessage(tRef.current, e, "det.loadFail"));
      });
    return () => {
      active = false;
      alive.current = false;
    };
  }, [token, source, listExpiresAt]);

  // List origin: at the list's expiry the page drops this detail and every token it holds.
  useEffect(() => {
    if (expiry == null) return;
    const t = setTimeout(() => expiredRef.current?.(), msLeft(expiry));
    return () => clearTimeout(t);
  }, [expiry]);

  async function openFile(fileId: string) {
    setFileErr(null);
    // Open the tab synchronously (popup blockers), then point it at the short-lived URL.
    const w = window.open("about:blank", "_blank");
    if (w) w.opener = null;
    try {
      const r = await call<{ url: string }>("getMyReceiptUrl", { token, fileId });
      if (w) w.location.href = r.url;
      else window.location.href = r.url;
    } catch (e) {
      w?.close();
      if (source === "list" && e instanceof ApiError) {
        if (LIST_GONE.has(e.reason)) return expiredRef.current?.();
        if (e.reason === "link_revoked") return refreshRef.current?.();
      }
      if (alive.current) setFileErr(errorMessage(t, e, "det.fileFail"));
    }
  }

  async function forgetDevice() {
    await Promise.all(anyDeviceSecrets().map((deviceSecret) => call("forgetDevice", { deviceSecret }).catch(() => undefined)));
    forgetDeviceSecret();
    if (alive.current) setForgot(true);
  }

  const back = onBack ? (
    <button type="button" className="btn text view-back" onClick={onBack}>
      <Icon name="arrow-left" /> {t("det.list")}
    </button>
  ) : null;

  if (err) {
    return (
      <div className="view-detail">
        {back}
        <Notice tone="error" live>{err}</Notice>
        {errorExtra}
      </div>
    );
  }
  if (!claim) {
    return (
      <div className="view-detail">
        {back}
        <Skeleton rows={4} label={t("det.loading")} />
      </div>
    );
  }

  const c = claim;
  const stepIdx = stepIndexForStatus(c.status);
  const label = stepsLabel(c.status, t);
  return (
    <div className="view-detail">
      {back}

      <Section className="view-overview" aria-label={t("det.overview")}>
        <div className="view-head">
          <h2 className="view-claimno">{c.claimNo}</h2>
          <ClaimBadge status={c.status} />
          {c.round > 1 && <Badge tone="cancelled">{t("c.round", { n: c.round })}</Badge>}
        </div>
        <div className="view-total">{t("det.total")} <strong>{formatCents(c.totalCents)}</strong></div>
        {c.status === "deposited" ? <Steps status="deposited" /> : stepIdx != null && label && <Steps current={stepIdx} label={label} />}

        {c.status === "check_pending" && c.payment?.status !== "void" && <p className="view-next muted">{t("det.nextCheck")}</p>}

        {(c.rejection || c.restored || c.actions.editToken || c.actions.cancelToken) && (
          <div className="view-claim-controls">
            {(c.rejection || c.restored || c.actions.lastChance || !c.actions.canRevise) && (
              <Notice tone={c.rejection ? "error" : "info"} title={c.rejection ? t("det.reason") : c.restored ? t("det.restored") : undefined} className="view-action">
                {(c.restored || c.rejection) && <p className="view-reason">{c.restored?.reason ?? c.rejection?.reason}</p>}
                {c.actions.lastChance && <p className="view-strong">{t("c.lastChance")}</p>}
                {!c.actions.canRevise && <p>{t("det.noRevise")}</p>}
              </Notice>
            )}
            {(c.actions.editToken || c.actions.cancelToken) && (
              <div className="view-claim-actions">
                {c.actions.editToken && (
                  <LinkButton variant="primary" to={tokenHref(PATHS.claimEdit, c.actions.editToken)}>{t(c.status === "rejected" ? "det.edit" : "det.editPending")}</LinkButton>
                )}
                {c.actions.cancelToken && (
                  <LinkButton variant="danger" to={tokenHref(PATHS.claimCancel, c.actions.cancelToken)}>{t("det.cancel")}</LinkButton>
                )}
              </div>
            )}
          </div>
        )}

        {c.payment && (
          <div className="view-payment">
            <p className="muted">
              {t("det.check", { no: c.payment.checkNumber })} · {t("det.issued", { date: formatDate(t.lang, c.payment.issuedDate) })} ·{" "}
              {c.payment.status === "void" ? t("det.voided") : c.payment.status === "deposited" ? t("det.deposited") : c.payment.delivery === "mail" ? t("det.mailed") : t("det.pickedUp")}
            </p>
            {c.actions.depositToken && (
              <Notice tone="info" title={t("det.checkSent")} className="view-action">
                <p>{t("det.depositAsk")}</p>
                <div className="view-action-buttons">
                  <LinkButton variant="primary" to={tokenHref(PATHS.claimDeposit, c.actions.depositToken)}>{t("det.deposit")}</LinkButton>
                </div>
              </Notice>
            )}
            {c.payment.status === "void" && c.status !== "deposited" && (
              <Notice tone="warn">{t("det.void")}</Notice>
            )}
          </div>
        )}

        {c.status === "cancelled" && (
          <Notice tone="info">
            {t("det.cancelled")}{c.cancelled?.reason ? ` (${c.cancelled.reason})` : ""}
          </Notice>
        )}
      </Section>

      <Section className="view-summary">
        <div className="muted">{c.committeeName} · {c.departmentName}</div>
        <hr className="ui-divider" />
        <dl className="view-dl">
          <dt>{t("det.claimant")}</dt>
          <dd>{c.claimant.nameKo} ({c.claimant.nameEn}) · {c.claimant.email}</dd>
          <dt>{t("det.payee")}</dt>
          <dd>
            {c.effectivePayee.nameEn} ·{" "}
            {c.effectivePayee.delivery === "pickup"
              ? t("c.pickup")
              : c.effectiveAddress
                ? `${c.effectiveAddress.line1}${c.effectiveAddress.line2 ? ", " + c.effectiveAddress.line2 : ""}, ${c.effectiveAddress.city}, ${c.effectiveAddress.state} ${c.effectiveAddress.zip}`
                : t("det.mail")}
          </dd>
        </dl>
      </Section>

      <Section title={t("det.receipts")}>
        {fileErr && <Notice tone="error" live>{fileErr}</Notice>}
        <ul className="view-receipts">
          {c.entries.map((e, i) => (
            <li key={e.receiptId}>
              <div className="view-receipt-top">
                <span className="view-receipt-main">
                  <span className="muted">{formatDate(t.lang, e.receiptDate)}</span>
                  <span className="view-merchant">{e.noMerchant ? t("c.noMerchantTag") : e.merchant}</span>
                </span>
                <strong className="view-amount">{formatCents(e.claimedCents)}</strong>
              </div>
              <ul className="view-allocs">
                {e.allocations.map((a, j) => (
                  <li key={j}>{a.itemCode} {a.itemName} — {a.description} {formatCents(a.amountCents)}</li>
                ))}
              </ul>
              {e.partialReason && <div className="muted">{t("det.partial", { amount: formatCents(e.receiptAmountCents), reason: e.partialReason })}</div>}
              {e.files.length > 0 && (
                <div className="view-files" aria-label={t("det.filesAria", { n: i + 1 })}>
                  {e.files.map((f, k) => (
                    <Button key={f.fileId} variant="text" onClick={() => void openFile(f.fileId)}>
                      {f.contentType === "application/pdf" ? t("det.viewPdf", { n: k + 1 }) : t("det.viewPhoto", { n: k + 1 })}
                    </Button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section className="view-history">
        <button type="button" className="btn text view-history-toggle" aria-expanded={historyOpen} onClick={() => setHistoryOpen((o) => !o)}>
          {historyOpen ? t("det.historyClose") : t("det.historyOpen")}
        </button>
        {historyOpen && (
          <ul className="timeline">
            {c.timeline.map((ev, i) => (
              <li key={i}>
                <span className="muted">{fmtTime(ev.at, t)}</span> <strong>{eventText(ev.type, ev.stage, t)}</strong>
                {ev.name && <span> · {ev.name}</span>}
                {ev.round > 1 && <span className="muted"> ({t("c.round", { n: ev.round })})</span>}
                {ev.reason && <div className="muted">{t("det.reasonLine", { reason: ev.reason })}</div>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {hasDevice && !forgot && (
        <button type="button" className="btn text view-small-link" onClick={() => void forgetDevice()}>{t("dev.forget")}</button>
      )}
      {forgot && <p className="ok view-small">{t("det.forgot")}</p>}
    </div>
  );
}
