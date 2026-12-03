// Routes owned by the codes module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import { deferredPage } from "../../ui/RetryableImport";

export const routes: RouteObject[] = [
  { path: PATHS.financeCodes, element: deferredPage(() => import("./FinanceCodesPage")) },
  { path: PATHS.adminCodes, element: deferredPage(() => import("./AdminCodesPage")) },
];
