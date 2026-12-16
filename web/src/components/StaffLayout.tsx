// Layout for logged-in position accounts (design 8.3.4 ⑩, 8.3.4-1 역할별 메뉴). Wrap staff pages with
// <StaffLayout allow={[...]}>. Redirects to /login when there is no staff session.
// Phone (< 640px): top bar (logo, or the square mark at <= 420px; name/initial menu with 내 정보·로그아웃) and a
// bottom tab bar (max 4 tabs; the last one may be a menu listing the rest). The tab bar hides while the
// on-screen keyboard is open. Larger screens: the top bar shows every menu link of the role when they fit on one
// line; otherwise (8.3.6 rule 5) logo + current screen name + a [메뉴] dropdown, and the name menu stays at the
// right of the first line. "Fits" is measured (bar width minus logo and name menu vs. the menu's natural width,
// ResizeObserver + document.fonts.ready); 1100px is only the first guess before measuring.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, Navigate, useLocation } from "react-router-dom";
import { createPortal } from "react-dom";
import type { AccountType } from "@shared/constants";
import { PATHS } from "@shared/urls";
import { useSession, type Veil } from "../lib/session";
import { ApiError } from "../lib/api";
import { chosenLastDay, registerDevice } from "../lib/remember/device";
import { RM } from "../lib/remember/messages";
import { setRememberNotice, useRememberNotice } from "../lib/remember/notices";
import { d7TabMarkerValid } from "../lib/remember/d7";
import { useReauth } from "../pages/accounts/components";
import { D7RecoveryScreen } from "../pages/accounts/D7Recovery";
import { markStaffScreen } from "../lib/performance";
import { LangScope } from "../i18n";
import {
  Button, ChurchLogo, Icon, LOGO_LABEL_ADMIN, LOGO_LABEL_QUEUE, Menu, Notice, Spinner, menuFits, useKeyboardOpen, type IconName, type MenuItem,
} from "../ui";


interface Dest {
  to: string;
  label: string;
}

const D = {
  queue: { to: PATHS.approverQueue, label: "결재 대기" },
  history: { to: PATHS.approverHistory, label: "청구 이력" },
  committee: { to: PATHS.committeeDepartments, label: "부장 결재 위임" },
  registrations: { to: PATHS.registrations, label: "등록 승인" },
  chairRegistrations: { to: PATHS.registrations, label: "부장 등록 승인" },
  payments: { to: PATHS.financePayments, label: "수표 발송" },
  financeCodes: { to: PATHS.financeCodes, label: "항목 코드" },
  aliases: { to: PATHS.financeAliases, label: "상호 별칭" },
  csv: { to: PATHS.financeCsv, label: "CSV" },
  adminHome: { to: PATHS.adminHome, label: "관리자 홈" },
  accounts: { to: PATHS.adminAccounts, label: "계정" },
  adminCodes: { to: PATHS.adminCodes, label: "위원회·부서" },
  adminQueue: { to: PATHS.adminQueue, label: "관리자 대기열" },
  mail: { to: PATHS.adminMail, label: "메일 설정" },
  mailJobs: { to: PATHS.adminMailJobs, label: "발송 실패" },
  ocr: { to: PATHS.adminOcr, label: "자동 읽기" },
  qr: { to: PATHS.adminQr, label: "QR" },
  audit: { to: PATHS.adminAudit, label: "감사 기록" },
  me: { to: PATHS.me, label: "내 정보" },
} satisfies Record<string, Dest>;

/** Desktop top menu: every destination of the role, in this order. */
const TOP_MENU: Record<AccountType, Dest[]> = {
  dept: [D.queue, D.history, D.me],
  chair: [D.queue, D.history, D.committee, D.chairRegistrations, D.me],
  finance: [D.queue, D.payments, D.history, D.financeCodes, D.aliases, D.csv, D.audit, D.me],
  admin: [
    D.adminHome, D.queue, D.history, D.adminQueue, D.accounts, D.registrations, D.adminCodes, D.committee,
    D.mail, D.mailJobs, D.ocr, D.qr, D.csv, D.audit, D.me,
  ],
};

/** A phone tab: a link, or a menu ("더보기", "위원회") listing more links. `short` is the visible text when it
 *  differs from the full name (the accessible name stays the full label, e.g. "수표" → "수표 발송"). */
type Tab =
  | { kind: "link"; dest: Dest; icon: IconName; short?: string }
  | { kind: "menu"; label: string; icon: IconName; items: Dest[] };

const TABS: Record<AccountType, Tab[]> = {
  dept: [
    { kind: "link", dest: D.queue, icon: "inbox" },
    { kind: "link", dest: D.history, icon: "list" },
    { kind: "link", dest: D.me, icon: "user" },
  ],
  chair: [
    { kind: "link", dest: D.queue, icon: "inbox" },
    { kind: "link", dest: D.history, icon: "list" },
    { kind: "menu", label: "위원회", icon: "users", items: [D.chairRegistrations, D.committee] },
    { kind: "link", dest: D.me, icon: "user" },
  ],
  finance: [
    { kind: "link", dest: D.queue, icon: "inbox" },
    { kind: "link", dest: D.payments, icon: "check-card", short: "수표" },
    { kind: "link", dest: D.history, icon: "list" },
    { kind: "menu", label: "더보기", icon: "more-horizontal", items: [D.financeCodes, D.aliases, D.csv, D.audit, D.me] },
  ],
  admin: [
    { kind: "link", dest: D.adminHome, icon: "home", short: "관리 홈" },
    { kind: "link", dest: D.adminQueue, icon: "inbox", short: "대기열" },
    { kind: "link", dest: D.history, icon: "list" },
    {
      kind: "menu", label: "더보기", icon: "more-horizontal",
      items: [D.queue, D.accounts, D.registrations, D.adminCodes, D.committee, D.mail, D.mailJobs, D.ocr, D.qr, D.csv, D.audit, D.me],
    },
  ],
};

/** First letter of the holder name (or account label) for the phone initial circle. */
export function initialOf(name: string): string {
  return Array.from(name.trim())[0] ?? "?";
}

/** Fallback collapse breakpoint before the first measurement (8.3.6 rule 5). */
const COLLAPSE_GUESS_PX = 1100;

/**
 * Decides whether the desktop top menu is collapsed into [메뉴]. Measures the hidden copy of the menu (`measure`)
 * against the room left in the bar (`inner`) by the logo (first child) and the name menu (`.topbar-end`).
 * Keeps keyboard focus when switching: focus in the link row moves to [메뉴], focus on [메뉴] moves to the
 * current (or first) link.
 */
function useCollapsedMenu(ready: boolean) {
  const inner = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(() => typeof window !== "undefined" && window.innerWidth < COLLAPSE_GUESS_PX);
  const refocus = useRef(false);

  const update = useCallback(() => {
    const bar = inner.current;
    const m = measure.current;
    if (!bar || !m) return;
    const cs = getComputedStyle(bar);
    const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const gap = parseFloat(cs.columnGap) || 0;
    const logo = (bar.firstElementChild as HTMLElement | null)?.getBoundingClientRect().width ?? 0;
    const end = bar.querySelector<HTMLElement>(".topbar-end")?.getBoundingClientRect().width ?? 0;
    const next = !menuFits({ bar: bar.clientWidth - pad, logo, end, menu: m.scrollWidth, gaps: 2 * gap });
    setCollapsed((prev) => {
      if (prev !== next) {
        const a = document.activeElement;
        refocus.current = !!a && bar.contains(a) && !bar.querySelector(".topbar-end")?.contains(a);
      }
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    update();
    const bar = inner.current;
    const m = measure.current;
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) update();
    });
    if (!bar || !m || typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => {
        cancelled = true;
        window.removeEventListener("resize", update);
      };
    }
    const ro = new ResizeObserver(() => update());
    ro.observe(bar);
    ro.observe(m);
    const end = bar.querySelector(".topbar-end");
    if (end) ro.observe(end);
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  }, [update, ready]);

  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const bar = inner.current;
    if (!bar) return;
    const target = collapsed
      ? bar.querySelector<HTMLElement>(".topbar-compact .ui-menu-trigger")
      : bar.querySelector<HTMLElement>('.topbar-nav [aria-current="page"]') ?? bar.querySelector<HTMLElement>(".topbar-nav a");
    target?.focus();
  }, [collapsed]);

  return { inner, measure, collapsed };
}

/** Dev only: the holder pressed [나중에] on the change screen in this tab (MustChangePage sets it). */
export const MUST_CHANGE_LATER_KEY = "epc.mustChangeLater";
function mustChangeLater(): boolean {
  try {
    return sessionStorage.getItem(MUST_CHANGE_LATER_KEY) === "1";
  } catch {
    return false;
  }
}

/** Staff screens are Korean only (design 8.3.7): shared UI parts inside always use "ko". */
export function StaffLayout(props: { allow?: AccountType[]; children: ReactNode }) {
  return (
    <LangScope lang="ko">
      <StaffShell {...props} />
    </LangScope>
  );
}

function StaffShell({ allow, children }: { allow?: AccountType[]; children: ReactNode }) {
  const { loading, account, mustChange, retryable, refresh, logout, veil, recheck } = useSession();
  const loc = useLocation();
  const keyboardOpen = useKeyboardOpen();
  const top = useCollapsedMenu(!loading && !!account);
  const ready = !loading && !retryable && !mustChange && !!account && (!account.adminSetPassword || mustChangeLater());
  useLayoutEffect(() => { if (ready) markStaffScreen(); }, [ready]);
  if (loading) {
    return (
      <main className="page">
        <Spinner /> 불러오는 중…
      </main>
    );
  }
  if (retryable) {
    return <main className="page narrow"><Notice tone="error">연결을 확인한 뒤 다시 시도해 주세요.</Notice>
      <Button onClick={() => void refresh()}>다시 시도</Button></main>;
  }
  // 9.14.10 A: an admin-set password must be changed first (dev: offered once per tab, [나중에] skips it).
  if (mustChange || (account?.adminSetPassword && !mustChangeLater())) return <Navigate to={PATHS.passwordMustChange} replace state={{ from: loc.pathname }} />;
  // 9.10.2 D7: while the tab marker is valid the tab stays on the change / completion screen, even without a login.
  if (!account && d7TabMarkerValid()) return <D7RecoveryScreen />;
  if (!account) return <Navigate to={PATHS.login} replace state={{ from: loc.pathname }} />;

  const type = account.accountType;
  const isAdmin = type === "admin";
  const display = account.holderName ?? account.label;
  const full = account.holderName ? `${account.label} · ${account.holderName}` : account.label;
  const isHere = (to: string) => loc.pathname === to;
  const nameMenu: MenuItem[] = [
    { heading: full },
    { label: <><Icon name="user" />내 정보</>, to: PATHS.me, current: isHere(PATHS.me) },
    { label: <><Icon name="logout" />로그아웃</>, onSelect: () => void logout() },
  ];

  return (
    <div className={keyboardOpen ? "staff-shell keyboard-open" : "staff-shell"}>
      <header className="topbar no-print">
        <div className={top.collapsed ? "topbar-inner is-collapsed" : "topbar-inner"} ref={top.inner}>
          <ChurchLogo
            linkTo={isAdmin ? PATHS.adminHome : PATHS.approverQueue}
            linkLabel={isAdmin ? LOGO_LABEL_ADMIN : LOGO_LABEL_QUEUE}
            markBelow={420}
          />
          {top.collapsed ? (
            <div className="topbar-compact">
              <span className="topbar-current">{TOP_MENU[type].find((m) => isHere(m.to))?.label ?? ""}</span>
              <Menu
                label="메뉴"
                triggerClassName="ui-menu-trigger topbar-menu-btn"
                active={TOP_MENU[type].some((m) => isHere(m.to))}
                trigger={<><Icon name="list" />메뉴</>}
                items={TOP_MENU[type].map((m) => ({ label: m.label, to: m.to, current: isHere(m.to) }))}
              />
            </div>
          ) : (
            <nav className="topbar-nav" aria-label="주 메뉴">
              {TOP_MENU[type].map((m) => (
                <NavLink key={m.to} to={m.to} end className="topbar-link">
                  {m.label}
                </NavLink>
              ))}
            </nav>
          )}
          <div className="topbar-end">
            <Menu
              label={`${display} 메뉴`}
              triggerClassName="ui-menu-trigger topbar-name"
              trigger={
                <>
                  <span className="topbar-initial" aria-hidden="true">{initialOf(display)}</span>
                  <span className="topbar-name-text">{display}</span>
                  <Icon name="chevron-down" />
                </>
              }
              items={nameMenu}
            />
          </div>
          {/* Hidden copy of the link row, only for measuring its natural one-line width. */}
          <div className="topbar-measure" ref={top.measure} aria-hidden="true">
            {TOP_MENU[type].map((m) => (
              <span key={m.to} className="topbar-link">{m.label}</span>
            ))}
          </div>
        </div>
      </header>
      <nav className="tabbar no-print" aria-label="주 메뉴">
        {TABS[type].map((t) =>
          t.kind === "link" ? (
            <NavLink key={t.dest.to} to={t.dest.to} end className="tab" aria-label={t.short ? t.dest.label : undefined}>
              <Icon name={t.icon} />
              <span className="tab-label">{t.short ?? t.dest.label}</span>
            </NavLink>
          ) : (
            <Menu
              key={t.label}
              label={t.label}
              up
              triggerClassName="tab"
              active={t.items.some((d) => isHere(d.to))}
              trigger={<><Icon name={t.icon} /><span className="tab-label">{t.label}</span></>}
              items={t.items.map((d) => ({ label: d.label, to: d.to, current: isHere(d.to) }))}
            />
          ),
        )}
      </nav>
      <RememberStatus />
      {allow && !allow.includes(type) ? <main className="page">이 화면을 볼 권한이 없습니다.</main> : children}
      {veil && <SessionVeil veil={veil} onRetry={() => void recheck()} />}
    </div>
  );
}

/**
 * E 2·3: "로그인을 확인하는 중…" over the staff screen. The screen is covered, not removed: everything else in the
 * page (the app root and portaled sheets) becomes inert, so open sheets, inputs and request keys stay as they are;
 * focus goes back where it was when the veil lifts.
 */
function SessionVeil({ veil, onRetry }: { veil: NonNullable<Veil>; onRetry: () => void }) {
  const self = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const made: Element[] = [];
    for (const el of Array.from(document.body.children)) {
      if (el === self.current || el.hasAttribute("inert")) continue;
      el.setAttribute("inert", "");
      made.push(el);
    }
    return () => {
      made.forEach((el) => el.removeAttribute("inert"));
      before?.focus?.();
    };
  }, []);
  return createPortal(
    <div className="session-veil" ref={self}>
      <div className="session-veil-card card" aria-live="polite">
        {veil.kind === "checking" ? (
          <p><Spinner /> {RM.checkingLogin}</p>
        ) : (
          <>
            <p>{veil.text}</p>
            {veil.kind === "stale" ? (
              <Button variant="primary" onClick={() => window.location.reload()}>새로고침</Button>
            ) : (
              <Button variant="primary" onClick={onRetry}>다시 시도</Button>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** 9.10.2 A "기억 상태 안내": one line under the top bar (role=status); a confirmed failure offers [다시 시도]. */
function RememberStatus() {
  const n = useRememberNotice();
  const { rememberCtx, refresh } = useSession();
  const { run, dialog } = useReauth();
  const [busy, setBusy] = useState(false);
  if (!n) return dialog;
  async function retry() {
    setBusy(true);
    try {
      await run(async () => {
        await refresh(); // the session (auth_time) of the current token, also right after a re-auth
        const ctx = rememberCtx();
        // D1 needs a login within 5 minutes: ask for the password first when it is older.
        if (!ctx || Date.now() / 1000 - ctx.authTime > 290) throw new ApiError("failed-precondition", "reauth_required", "");
        const day = chosenLastDay(ctx.uid);
        if (!day) return setRememberNotice(null);
        await registerDevice(ctx, day);
      }).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {dialog}
      <div className="remember-status no-print" role="status">
        <Notice tone={n.checking ? "info" : n.retry ? "warn" : "info"} loading={n.checking}
          action={n.retry ? <Button variant="text" busy={busy} onClick={() => void retry()}>다시 시도</Button>
            : !n.checking ? <Button variant="text" onClick={() => setRememberNotice(null)}>닫기</Button> : undefined}>
          {n.text}
        </Notice>
      </div>
    </>
  );
}
