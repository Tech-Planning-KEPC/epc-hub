// Routes owned by the mail module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errors";
import MailSettingsPage from "./MailSettingsPage";
import MailConfirmPage from "./MailConfirmPage";
import MailJobsPage from "./MailJobsPage";

export const routes: RouteObject[] = [
  { path: PATHS.adminMail, element: <MailSettingsPage /> },
  { path: PATHS.adminMailConfirm, element: <MailConfirmPage /> },
  { path: PATHS.adminMailJobs, element: <MailJobsPage /> },
];
