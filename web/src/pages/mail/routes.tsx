// Routes owned by the mail module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errors";
import { deferredPage } from "../../ui/RetryableImport";

export const routes: RouteObject[] = [
  { path: PATHS.adminMail, element: deferredPage(() => import("./MailSettingsPage")) },
  { path: PATHS.adminMailConfirm, element: deferredPage(() => import("./MailConfirmPage"), true) },
  { path: PATHS.adminMailJobs, element: deferredPage(() => import("./MailJobsPage")) },
];
