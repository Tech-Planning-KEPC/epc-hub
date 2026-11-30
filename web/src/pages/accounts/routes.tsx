// Routes owned by the accounts module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import { InitialLoginPage, LoginPage } from "./LoginPages";
import { PasswordCompletePage, PasswordForgotPage, RegisterCompletePage, RegisterPage } from "./RegisterPages";
import { MePage } from "./MePage";
import { RegistrationsPage } from "./RegistrationsPage";
import { AdminAccountsPage } from "./AdminAccountsPage";
import { AdminAuditPage } from "./AdminAuditPage";

export const routes: RouteObject[] = [
  { path: PATHS.login, element: <LoginPage /> },
  { path: PATHS.initialLogin, element: <InitialLoginPage /> },
  { path: PATHS.register, element: <RegisterPage /> },
  { path: PATHS.registerComplete, element: <RegisterCompletePage /> },
  { path: PATHS.passwordForgot, element: <PasswordForgotPage /> },
  { path: PATHS.passwordComplete, element: <PasswordCompletePage /> },
  { path: PATHS.me, element: <MePage /> },
  { path: PATHS.registrations, element: <RegistrationsPage /> },
  { path: PATHS.adminAccounts, element: <AdminAccountsPage /> },
  { path: PATHS.adminAudit, element: <AdminAuditPage /> },
];
