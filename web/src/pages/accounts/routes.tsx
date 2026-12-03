// Routes owned by the accounts module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import { LoginPage } from "./LoginPages";
import { PasswordCompletePage, PasswordForgotPage, RegisterCompletePage, RegisterPage } from "./RegisterPages";
import { deferredPage } from "../../ui/RetryableImport";

export const routes: RouteObject[] = [
  { path: PATHS.login, element: <LoginPage /> },
  { path: PATHS.initialLogin, element: <RegisterPage /> }, // 9.14.4: old "처음 로그인" links go to /login
  { path: PATHS.register, element: <RegisterPage /> },
  { path: PATHS.registerComplete, element: <RegisterCompletePage /> },
  { path: PATHS.passwordForgot, element: <PasswordForgotPage /> },
  { path: PATHS.passwordComplete, element: <PasswordCompletePage /> },
  { path: PATHS.me, element: deferredPage(() => import("./MePage").then((m) => ({ default: m.MePage }))) },
  { path: PATHS.registrations, element: deferredPage(() => import("./RegistrationsPage").then((m) => ({ default: m.RegistrationsPage }))) },
  { path: PATHS.adminAccounts, element: deferredPage(() => import("./AdminAccountsPage").then((m) => ({ default: m.AdminAccountsPage }))) },
  { path: PATHS.adminAudit, element: deferredPage(() => import("./AdminAuditPage").then((m) => ({ default: m.AdminAuditPage }))) },
  { path: PATHS.passwordSelfReset, element: deferredPage(() => import("./SelfResetPages").then((m) => ({ default: m.PasswordSelfResetPage }))) },
  { path: PATHS.passwordMustChange, element: deferredPage(() => import("./MustChangePage").then((m) => ({ default: m.MustChangePage }))) },
];
