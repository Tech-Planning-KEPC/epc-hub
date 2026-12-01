// Routes owned by the workflow module (approver queue, history/search, claim detail/print, committee, admin queue,
// admin home, claim-entry QR).
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import "./workflow.css";
import QueuePage from "./QueuePage";
import HistoryPage from "./HistoryPage";
import ClaimPage from "./ClaimPage";
import PrintPage from "./PrintPage";
import CommitteePage from "./CommitteePage";
import AdminQueuePage from "./AdminQueuePage";
import AdminHomePage, { ADMIN_QR_PATH } from "./AdminHomePage";
import AdminQrPage from "./AdminQrPage";
import AdminOcrSettings, { ADMIN_OCR_PATH } from "./AdminOcrSettings";

export const routes: RouteObject[] = [
  { path: PATHS.approverQueue, element: <QueuePage /> },
  { path: PATHS.approverHistory, element: <HistoryPage /> },
  { path: "/app/claims/:claimId", element: <ClaimPage /> },
  { path: "/app/claims/:claimId/print", element: <PrintPage /> },
  { path: PATHS.committeeDepartments, element: <CommitteePage /> },
  { path: PATHS.adminQueue, element: <AdminQueuePage /> },
  { path: PATHS.adminHome, element: <AdminHomePage /> },
  { path: ADMIN_QR_PATH, element: <AdminQrPage /> },
  { path: ADMIN_OCR_PATH, element: <AdminOcrSettings /> },
];
