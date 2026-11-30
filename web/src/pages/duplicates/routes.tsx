// Routes owned by the duplicates module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import "./errorTexts";
import DuplicatesPage from "./DuplicatesPage";
import AliasesPage from "./AliasesPage";

export const routes: RouteObject[] = [
  { path: "/finance/claims/:claimId/duplicates", element: <DuplicatesPage /> },
  { path: "/finance/aliases", element: <AliasesPage /> },
];
