// Routes owned by the claimant module (design.md 8.1). App.tsx composes all modules.
// /claim/deposit is owned by the payments module.
import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, type RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { Skeleton } from "../../ui";
import { ClaimantLang } from "../../i18n";
import "./errorTexts";
import "./claimant.css";

const ClaimNewPage = lazy(() => import("./ClaimNewPage"));
const ClaimViewPage = lazy(() => import("./ClaimViewPage"));
const ClaimEditPage = lazy(() => import("./ClaimEditPage"));
const ClaimCancelPage = lazy(() => import("./ClaimCancelPage"));
const ReportPage = lazy(() => import("./ReportPage"));

// ClaimantLang: these screens use the chosen language (design 8.3.7).
const wrap = (el: ReactNode) => (
  <ClaimantLang>
    <Suspense fallback={<main className="page narrow"><Skeleton rows={3} /></main>}>{el}</Suspense>
  </ClaimantLang>
);

export const routes: RouteObject[] = [
  // design 8.1 entry link/QR is /claim
  { path: "/claim", element: <Navigate to={PATHS.claimNew} replace /> },
  { path: PATHS.claimNew, element: wrap(<ClaimNewPage />) },
  { path: PATHS.claimView, element: wrap(<ClaimViewPage />) },
  { path: PATHS.claimEdit, element: wrap(<ClaimEditPage />) },
  { path: PATHS.claimCancel, element: wrap(<ClaimCancelPage />) },
  { path: PATHS.problemReport, element: wrap(<ReportPage />) },
];
