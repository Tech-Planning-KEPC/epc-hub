// Routes owned by the codes module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import FinanceCodesPage from "./FinanceCodesPage";
import AdminCodesPage from "./AdminCodesPage";

export const routes: RouteObject[] = [
  { path: PATHS.financeCodes, element: <FinanceCodesPage /> },
  { path: PATHS.adminCodes, element: <AdminCodesPage /> },
];
