import { createBrowserRouter, Link, Outlet, RouterProvider, type RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { routes as claimantRoutes } from "./pages/claimant/routes";
import { routes as accountsRoutes } from "./pages/accounts/routes";
import { routes as codesRoutes } from "./pages/codes/routes";
import { routes as mailRoutes } from "./pages/mail/routes";
import { routes as duplicatesRoutes } from "./pages/duplicates/routes";
import { routes as workflowRoutes } from "./pages/workflow/routes";
import { routes as paymentsRoutes } from "./pages/payments/routes";
import { SessionProvider } from "./lib/session";
import { AppHeader, LinkButton } from "./ui";
import { ClaimantLang, LangProvider, useT } from "./i18n";

// URL map: see functions/src/shared/urls.ts (PATHS). Each module adds its own routes in pages/<module>/routes.tsx.

/** Home `/` (design 8.3.4 ① and 8.4). */
function Home() {
  const t = useT();
  return (
    <div className="home-page">
      <main className="home-main">
        <AppHeader variant="home" />
        <h1>{t("home.title")}</h1>
        <div className="home-actions">
          <LinkButton variant="primary" size="lg" block to="/claim/new">{t("home.new")}</LinkButton>
          <LinkButton variant="secondary" block to="/claim/view">{t("home.view")}</LinkButton>
        </div>
      </main>
      <footer className="home-footer">
        <Link className="home-staff-link" to={PATHS.login}>{t("home.staff")} <span aria-hidden="true">›</span></Link>
        <Link className="home-staff-link" to={PATHS.problemReport} state={{ fromHome: true }}>{t("report.title")}</Link>
      </footer>
    </div>
  );
}

function NotFound() {
  return (
    <main className="page narrow">
      <h1>페이지를 찾을 수 없습니다</h1>
      <Link to="/">처음으로</Link>
    </main>
  );
}

function StaffSessionRoute() {
  return <SessionProvider><Outlet /></SessionProvider>;
}

const all: RouteObject[] = [
  { path: "/", element: <ClaimantLang><Home /></ClaimantLang> },
  ...claimantRoutes,
  ...paymentsRoutes.filter((route) => route.path === PATHS.claimDeposit),
  {
    element: <StaffSessionRoute />,
    children: [
      ...accountsRoutes,
      ...codesRoutes,
      ...mailRoutes,
      ...duplicatesRoutes,
      ...workflowRoutes,
      ...paymentsRoutes.filter((route) => route.path !== PATHS.claimDeposit),
    ],
  },
  { path: "*", element: <NotFound /> },
];

const router = createBrowserRouter(all);

export default function App() {
  return (
    <LangProvider>
      <RouterProvider router={router} />
    </LangProvider>
  );
}
