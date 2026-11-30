// Routes owned by the payments module. Add RouteObjects here; App.tsx composes all modules.
import type { RouteObject } from "react-router-dom";
import { PATHS } from "@shared/urls";
import "./errorTexts";
import FinancePaymentsPage from "./FinancePaymentsPage";
import FinanceCsvPage from "./FinanceCsvPage";
import ClaimDepositPage from "./ClaimDepositPage";

export const routes: RouteObject[] = [
  { path: PATHS.financePayments, element: <FinancePaymentsPage /> },
  { path: PATHS.financeCsv, element: <FinanceCsvPage /> },
  { path: PATHS.claimDeposit, element: <ClaimDepositPage /> },
];
