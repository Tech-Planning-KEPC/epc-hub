// Routes owned by the payments module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import { ClaimantLang } from "../../i18n";
import { Skeleton } from "../../ui";
import { RetryableImport } from "../../ui/RetryableImport";

import FinancePaymentsPage from "./FinancePaymentsPage";
import FinanceCsvPage from "./FinanceCsvPage";

const loadClaimDeposit = () => import("./ClaimDepositPage");

export const routes: RouteObject[] = [
  { path: PATHS.financePayments, element: <FinancePaymentsPage /> },
  { path: PATHS.financeCsv, element: <FinanceCsvPage /> },
  // The deposit page is a claimant screen: it uses the chosen language (design 8.3.7).
  { path: PATHS.claimDeposit, element: <ClaimantLang><RetryableImport load={loadClaimDeposit} tokenRoute fallback={<main className="page narrow"><Skeleton rows={3} /></main>} /></ClaimantLang> },
];
