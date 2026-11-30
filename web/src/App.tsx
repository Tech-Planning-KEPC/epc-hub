import { createBrowserRouter, Link, RouterProvider, type RouteObject } from "react-router-dom";
import { routes as claimantRoutes } from "./pages/claimant/routes";
import { routes as accountsRoutes } from "./pages/accounts/routes";
import { routes as codesRoutes } from "./pages/codes/routes";
import { routes as mailRoutes } from "./pages/mail/routes";
import { routes as duplicatesRoutes } from "./pages/duplicates/routes";
import { routes as workflowRoutes } from "./pages/workflow/routes";
import { routes as paymentsRoutes } from "./pages/payments/routes";
import { SessionProvider } from "./lib/session";

// URL map: see functions/src/shared/urls.ts (PATHS). Each module adds its own routes in pages/<module>/routes.tsx.

function Home() {
  return (
    <main className="page narrow">
      <h1>임마누엘장로교회 지출청구</h1>
      <div className="stack">
        <Link className="btn primary big" to="/claim/new">지출 청구서 작성하기</Link>
        <Link className="btn big" to="/claim/view">내 청구 확인하기</Link>
        <Link className="btn ghost" to="/login">부장·위원장·재정부·관리자 로그인</Link>
      </div>
    </main>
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
