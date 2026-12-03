// Routes owned by the payments module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import { ClaimantLang } from "../../i18n";
import FinancePaymentsPage from "./FinancePaymentsPage";
import FinanceCsvPage from "./FinanceCsvPage";
import ClaimDepositPage from "./ClaimDepositPage";

export const routes: RouteObject[] = [
  { path: PATHS.financePayments, element: <FinancePaymentsPage /> },
  { path: PATHS.financeCsv, element: <FinanceCsvPage /> },
  // The deposit page is a claimant screen: it uses the chosen language (design 8.3.7).
  { path: PATHS.claimDeposit, element: <ClaimantLang><ClaimDepositPage /></ClaimantLang> },
];
