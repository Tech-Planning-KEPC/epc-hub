// Routes owned by the workflow module (approver queue, history/search, claim detail/print, committee, admin queue,
// admin home, claim-entry QR).
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import "./workflow.css";
import { deferredPage } from "../../ui/RetryableImport";
import { SIGNATURE_SETTINGS_PATH } from "../signatures/api";

export const routes: RouteObject[] = [
  { path: PATHS.approverQueue, element: deferredPage(() => import("./QueuePage")) },
  { path: PATHS.approverHistory, element: deferredPage(() => import("./HistoryPage")) },
  { path: "/app/claims/:claimId", element: deferredPage(() => import("./ClaimPage")) },
  { path: "/app/claims/:claimId/print", element: deferredPage(() => import("./PrintPage")) },
  { path: PATHS.committeeDepartments, element: deferredPage(() => import("./CommitteePage")) },
  { path: PATHS.adminQueue, element: deferredPage(() => import("./AdminQueuePage")) },
  { path: PATHS.adminHome, element: deferredPage(() => import("./AdminHomePage")) },
  { path: PATHS.adminQr, element: deferredPage(() => import("./AdminQrPage")) },
  { path: PATHS.adminOcr, element: deferredPage(() => import("./AdminOcrSettings")) },
  { path: SIGNATURE_SETTINGS_PATH, element: deferredPage(() => import("../signatures/AdminSignatureSettings")) },
];
