// Routes owned by the duplicates module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import "./errorTexts";
import { deferredPage } from "../../ui/RetryableImport";

export const routes: RouteObject[] = [
  { path: "/finance/claims/:claimId/duplicates", element: deferredPage(() => import("./DuplicatesPage")) },
  { path: "/finance/aliases", element: deferredPage(() => import("./AliasesPage")) },
];
