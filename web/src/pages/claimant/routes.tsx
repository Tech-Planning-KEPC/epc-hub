// Routes owned by the claimant module (design.md 8.1). App.tsx composes all modules.
// /claim/deposit is owned by the payments module.
import { type ComponentType } from "react";
import { Navigate, type RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import { Skeleton } from "../../ui";
import { ClaimantLang } from "../../i18n";
import { RetryableImport } from "../../ui/RetryableImport";
import { ClaimantSessionBoundary } from "./components/ClaimantSessionBoundary";
import "./errorTexts";
import "./claimant.css";

const loadClaimNew = () => import("./ClaimNewPage");
const loadClaimView = () => import("./ClaimViewPage");
const loadClaimEdit = () => import("./ClaimEditPage");
const loadClaimCancel = () => import("./ClaimCancelPage");
const loadReport = () => import("./ReportPage");

// ClaimantLang: these screens use the chosen language (design 8.3.7).
const fallback = <main className="page narrow"><Skeleton rows={3} /></main>;
const wrap = (load: () => Promise<{ default: ComponentType }>, tokenRoute = false) => (
  <ClaimantLang>
    <ClaimantSessionBoundary>
      <RetryableImport load={load} tokenRoute={tokenRoute} fallback={fallback} />
    </ClaimantSessionBoundary>
  </ClaimantLang>
);

export const routes: RouteObject[] = [
  // design 8.1 entry link/QR is /claim
  { path: "/claim", element: <Navigate to={PATHS.claimNew} replace /> },
  { path: PATHS.claimNew, element: wrap(loadClaimNew) },
  { path: PATHS.claimView, element: wrap(loadClaimView, true) },
  { path: PATHS.claimEdit, element: wrap(loadClaimEdit, true) },
  { path: PATHS.claimCancel, element: wrap(loadClaimCancel, true) },
  { path: PATHS.problemReport, element: wrap(loadReport) },
];
