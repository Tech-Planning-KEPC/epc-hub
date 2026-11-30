// payments module: export every Cloud Function of this module from here (design.md 11).
import { sendPaymentDef } from "./send";
import { confirmDepositDef, financeConfirmDepositDef, getDepositInfoDef } from "./deposit";
import { recordVoidPhysicalStatusDef, voidPaymentDef } from "./void";
import { exportCsvDef } from "./csv";
import { listCheckPendingClaimsDef, listPaymentsDef } from "./list";

export const sendPayment = sendPaymentDef.fn;
export const confirmDeposit = confirmDepositDef.fn;
export const getDepositInfo = getDepositInfoDef.fn;
export const financeConfirmDeposit = financeConfirmDepositDef.fn;
export const voidPayment = voidPaymentDef.fn;
export const recordVoidPhysicalStatus = recordVoidPhysicalStatusDef.fn;
export const exportCsv = exportCsvDef.fn;
export const listCheckPendingClaims = listCheckPendingClaimsDef.fn;
export const listPayments = listPaymentsDef.fn;

// Tests import the *Def handlers from the files directly. The jobs module imports sendDueDepositReminders and
// listUnpaidOver30 from ./jobs (plain functions are not exported here so they are not mistaken for deployables).
