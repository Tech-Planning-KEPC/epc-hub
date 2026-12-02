import { createBrowserRouter, Link, RouterProvider, type RouteObject } from "react-router-dom";
import { routes as claimantRoutes } from "./pages/claimant/routes";
import { routes as accountsRoutes } from "./pages/accounts/routes";
import { routes as codesRoutes } from "./pages/codes/routes";
import { routes as mailRoutes } from "./pages/mail/routes";
import { routes as duplicatesRoutes } from "./pages/duplicates/routes";
import { routes as workflowRoutes } from "./pages/workflow/routes";
import { routes as paymentsRoutes } from "./pages/payments/routes";
import { SessionProvider } from "./lib/session";
import { AppHeader, LinkButton } from "./ui";

// URL map: see functions/src/shared/urls.ts (PATHS). Each module adds its own routes in pages/<module>/routes.tsx.

/** Home `/` (design 8.3.4 ①): centered logo, title, the two claimant actions, staff login link. Nothing else. */
function Home() {
  return (
    <div className="home-page">
      <main className="home-main">
        <AppHeader variant="home" />
        <h1>온라인 지출 청구</h1>
        <div className="home-actions">
          <LinkButton variant="primary" size="lg" block to="/claim/new">지출 청구서 작성하기</LinkButton>
          <LinkButton variant="secondary" block to="/claim/view">내 청구 확인하기</LinkButton>
        </div>
      </main>
      <Link className="home-staff-link" to="/login">부장·위원장·재정부 로그인 <span aria-hidden="true">›</span></Link>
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

const all: RouteObject[] = [
  { path: "/", element: <Home /> },
  ...claimantRoutes,
  ...accountsRoutes,
  ...codesRoutes,
  ...mailRoutes,
  ...duplicatesRoutes,
  ...workflowRoutes,
  ...paymentsRoutes,
  { path: "*", element: <NotFound /> },
];

const router = createBrowserRouter(all);

export default function App() {
  return (
    <SessionProvider>
      <RouterProvider router={router} />
    </SessionProvider>
  );
}
