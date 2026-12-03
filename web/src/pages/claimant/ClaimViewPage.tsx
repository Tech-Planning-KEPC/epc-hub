// /claim/view — 내 청구 확인 (design 8.1 내 청구 목록·개인 조회 화면, 8.3.4 ⑥⑦, 10.3 listMyClaims, Q49).
// - /claim/view#t=<view token> (mail link): the personal view. The token is removed from the address bar at once.
// - /claim/view without a token: the email box at once → code → the list of that email's claims. The list and its
//   row tokens live only in this page's memory (never storage or the address bar); late responses are dropped by
//   request sequence numbers; everything is cleared at the list's expiry or when the page goes away. Reload starts
//   again at the email box. Tapping a row opens the detail in the same page (history entry without a token, so the
//   browser's back button returns to the list).
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { formatCents } from "@shared/money";
import { call, ApiError } from "../../lib/api";
import { AppHeader, Button, Empty, LinkButton, ListRow, Notice, PageTitle, Skeleton } from "../../ui";
import { useHashToken } from "./lib/hashToken";
import { ensureAnonymous, newPrepareRequestId, StaffSessionError } from "./lib/anon";
import { EmailVerify } from "./components/EmailVerify";
import { RequestLinks } from "./components/RequestLinks";
import { KakaoNotice } from "./components/KakaoNotice";
import { StaffNotice } from "./components/StaffNotice";
import { ClaimBadge, ClaimDetail } from "./view/ClaimDetail";
import { createSeq, findItem, isExpired, listIsEmpty, msLeft, rowSub, visibleGroups, type MyClaimItem, type MyClaimsList } from "./view/model";
import { useT } from "../../i18n";
import { errorMessage } from "../../i18n/errors";
import "./view.css";

export type { MyClaim } from "./view/ClaimDetail";

export default function ClaimViewPage() {
  const t = useT();
  const token = useHashToken();
  return (
    <>
      <AppHeader linkTo="/" />
      <main className="page narrow claimant-page view-page">
        <PageTitle>{t("view.title")}</PageTitle>
        <KakaoNotice />
        {token ? (
          <>
            <ClaimDetail token={token} source="mail" errorExtra={<LinkButton variant="secondary" to={PATHS.claimView}>{t("view.title")}</LinkButton>} />
            <RequestLinks />
          </>
        ) : (
          <MyClaims />
        )}
      </main>
    </>
  );
}

/** History state of an open detail (no token: the token stays in memory). */
interface ViewHistoryState {
  myClaim?: string;
}

/** Reasons that mean this lookup can no longer list: verify again with a fresh lookup draft. */
const LOOKUP_GONE = new Set(["lookup_expired", "draft_expired", "draft_replaced", "draft_wrong_kind", "draft_not_found", "draft_not_owned"]);

type Phase = "preparing" | "email" | "loading" | "list" | "expired" | "error";

function MyClaims() {
  const t = useT();
  // Callbacks read the language through a ref: switching it must not restart the lookup.
  const tRef = useRef(t);
  tRef.current = t;
  const location = useLocation();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>("preparing");
  const [draftId, setDraftId] = useState<string | null>(null);
  const [list, setList] = useState<MyClaimsList | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(createSeq()).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Claim that was open when the list expired: reopened after the email is verified again. */
  const reopen = useRef<string | null>(null);
  const historyClaim = (location.state as ViewHistoryState | null)?.myClaim ?? null;
  const detailItem = selectedId && historyClaim === selectedId ? findItem(list, selectedId) : null;
  const detailOpenRef = useRef<string | null>(null);
  detailOpenRef.current = detailItem?.claimId ?? null;

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const prepare = useCallback(async () => {
    const k = seq.next();
    setPhase("preparing");
    setErr(null);
    setDraftId(null);
    try {
      await ensureAnonymous();
      const r = await call<{ draftId: string }>("createDraft", { kind: "lookup", prepareRequestId: newPrepareRequestId() });
      if (!seq.isCurrent(k)) return;
      setDraftId(r.draftId);
      setPhase("email");
    } catch (e) {
      if (!seq.isCurrent(k)) return;
      setErr(e instanceof StaffSessionError ? "staff" : tRef.current("c.cantStart"));
      setPhase("error");
    }
  }, [seq]);

  /** The list's time is up: forget the list, the open detail and every token, then ask for the email again. */
  const expire = useCallback(() => {
    seq.invalidate();
    clearTimer();
    reopen.current = detailOpenRef.current ?? reopen.current;
    setList(null);
    setSelectedId(null);
    setDraftId(null);
    setErr(null);
    setPhase("expired");
  }, [seq]);

  const loadList = useCallback(
    async (id: string) => {
      const k = seq.next();
      setPhase("loading");
      setErr(null);
      try {
        const r = await call<MyClaimsList>("listMyClaims", { draftId: id });
        if (!seq.isCurrent(k)) return; // left the screen, expired, or a newer request
        if (isExpired(r.expiresAt)) return expire();
        setList(r);
        setPhase("list");
        clearTimer();
        timer.current = setTimeout(expire, msLeft(r.expiresAt));
        const again = reopen.current;
        reopen.current = null;
        if (again && findItem(r, again)) {
          setSelectedId(again);
          if (historyClaim !== again) navigate(location.pathname, { state: { myClaim: again } satisfies ViewHistoryState });
        }
      } catch (e) {
        if (!seq.isCurrent(k)) return;
        if (e instanceof ApiError && LOOKUP_GONE.has(e.reason)) return expire();
        setErr(errorMessage(tRef.current, e, "view.loadFail"));
        setPhase("error");
      }
    },
    [seq, expire, navigate, location.pathname, historyClaim],
  );

  useEffect(() => {
    void prepare();
    // Back/forward cache: a page restored from memory must not bring the list back (10.3) — start over.
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pageshow", onShow);
      seq.invalidate();
      clearTimer();
    };
  }, [prepare, seq]);

  function openItem(i: MyClaimItem) {
    setSelectedId(i.claimId);
    navigate(location.pathname, { state: { myClaim: i.claimId } satisfies ViewHistoryState });
  }

  if (detailItem && list && phase === "list") {
    return (
      <ClaimDetail
        key={detailItem.claimId + detailItem.token}
        token={detailItem.token}
        source="list"
        listExpiresAt={list.expiresAt}
        onBack={() => navigate(-1)}
        onListExpired={expire}
        onLinkRevoked={() => { if (draftId) void loadList(draftId); }}
      />
    );
  }

  if (phase === "expired") {
    return (
      <Notice tone="warn" live className="view-expired">
        <p>{t("view.expired")}</p>
        <div className="view-action-buttons">
          <Button variant="primary" onClick={() => void prepare()}>{t("view.reverify")}</Button>
        </div>
      </Notice>
    );
  }

  if (phase === "error") {
    if (err === "staff") return <StaffNotice />;
    return (
      <Notice tone="error" live>
        <p>{err}</p>
        <div className="view-action-buttons">
          <Button variant="secondary" onClick={() => (draftId ? void loadList(draftId) : void prepare())}>{t("c.retry")}</Button>
        </div>
      </Notice>
    );
  }

  if (phase === "loading") return <Skeleton rows={3} variant="row" label={t("view.loadingList")} />;

  if (phase === "list" && list) {
    const groups = visibleGroups(list, t);
    return (
      <div className="view-list">
        {listIsEmpty(list) ? (
          <Empty action={<LinkButton variant="primary" to={PATHS.claimNew}>{t("home.new")}</LinkButton>}>
            {t("view.empty")}
          </Empty>
        ) : (
          groups.map((g) => (
            <section key={g.key} className="view-group" aria-labelledby={`view-group-${g.key}`}>
              <h2 id={`view-group-${g.key}`} className="view-group-title">{g.title}</h2>
              <div className="ui-list">
                {g.items.map((i) => (
                  <ListRow
                    key={i.claimId}
                    title={i.claimNo}
                    badge={<ClaimBadge status={i.status} />}
                    sub={rowSub(i, t)}
                    amount={formatCents(i.totalCents)}
                    onClick={() => openItem(i)}
                  />
                ))}
              </div>
            </section>
          ))
        )}
        {list.more && <p className="muted view-more">{t("view.more")}</p>}
        <RequestLinks draftId={draftId} />
      </div>
    );
  }

  // preparing / email: the email box is shown at once (the send button waits for the draft).
  return (
    <div className="view-email">
      <EmailVerify
        mode="lookup"
        publicDevice={false}
        draftId={draftId}
        onVerified={() => {
          if (draftId) void loadList(draftId);
        }}
      />
    </div>
  );
}
