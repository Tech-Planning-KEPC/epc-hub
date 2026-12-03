// Routes owned by the accounts module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import { LoginPage } from "./LoginPages";
import { PasswordCompletePage, PasswordForgotPage, RegisterCompletePage, RegisterPage } from "./RegisterPages";
import { MePage } from "./MePage";
import { RegistrationsPage } from "./RegistrationsPage";
import { AdminAccountsPage } from "./AdminAccountsPage";
import { AdminAuditPage } from "./AdminAuditPage";
import { PasswordSelfResetPage } from "./SelfResetPages";
import { MustChangePage } from "./MustChangePage";

export const routes: RouteObject[] = [
  { path: PATHS.login, element: <LoginPage /> },
  { path: PATHS.initialLogin, element: <RegisterPage /> }, // 9.14.4: old "처음 로그인" links go to /login
  { path: PATHS.register, element: <RegisterPage /> },
  { path: PATHS.registerComplete, element: <RegisterCompletePage /> },
  { path: PATHS.passwordForgot, element: <PasswordForgotPage /> },
  { path: PATHS.passwordComplete, element: <PasswordCompletePage /> },
  { path: PATHS.me, element: <MePage /> },
  { path: PATHS.registrations, element: <RegistrationsPage /> },
  { path: PATHS.adminAccounts, element: <AdminAccountsPage /> },
  { path: PATHS.adminAudit, element: <AdminAuditPage /> },
  { path: PATHS.passwordSelfReset, element: <PasswordSelfResetPage /> },
  { path: PATHS.passwordMustChange, element: <MustChangePage /> },
];
