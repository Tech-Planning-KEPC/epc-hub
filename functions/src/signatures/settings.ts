import type { Transaction } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { denied, precondition } from "../lib/errors";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { proofHolderState, signatureRestoreHold } from "./lifecycle";
import { requireSignatureAppCheck, signatureSettingsRef } from "./mode";
import { signatureConsentRef } from "./libraryData";
import { approvedSignatureModel, signatureFakeEnabled, signatureInferUrl, SIGNATURE_NOTICE_VERSION } from "./aiConfig";

export async function requireSignatureStaff(req: CallableRequest<unknown>) {
  requireSignatureAppCheck(req);
  return requireStaff(req, { types: ["dept", "chair"] });
}

export async function recheckSignatureStaff(tx: Transaction, s: StaffSession) {
  if (signatureRestoreHold()) precondition("signature_restore_hold");
  const account = await recheckStaffInTx(tx, s);
  if (account.accountType !== "dept" && account.accountType !== "chair") denied("wrong_account_type");
  if (await proofHolderState(tx, s.accountId, account.holderRound) !== "active") denied("signature_library_unavailable");
  return account.holderRound;
}

export interface SignatureAiState {
  enabled: boolean;
  noticeVersion: string;
  aiGeneration: number;
  modeGeneration: number;
}

export interface SignatureConsent {
  agreed: boolean;
  noticeVersion: string | null;
  generation: number;
}

export async function readSignatureAi(tx: Transaction): Promise<SignatureAiState> {
  const value = (await tx.get(signatureSettingsRef())).data();
  const modeGeneration = value?.generation ?? 0;
  const aiGeneration = value?.aiGeneration ?? 0;
  const noticeVersion = value?.noticeVersion ?? SIGNATURE_NOTICE_VERSION;
  if (!Number.isSafeInteger(modeGeneration) || modeGeneration < 0 ||
    !Number.isSafeInteger(aiGeneration) || aiGeneration < 0 || typeof noticeVersion !== "string" ||
    !/^[A-Za-z0-9_-]{1,40}$/.test(noticeVersion)) precondition("signature_settings_invalid");
  return {
    enabled: value?.aiEnabled === true && (signatureFakeEnabled() || !!(approvedSignatureModel() && signatureInferUrl())),
    modeGeneration,
    aiGeneration,
    noticeVersion,
  };
}

export async function readSignatureConsent(tx: Transaction, accountId: string, holderRound: number): Promise<SignatureConsent> {
  const value = (await tx.get(signatureConsentRef(accountId, holderRound))).data();
  return { agreed: value?.agreed === true, noticeVersion: value?.noticeVersion ?? null, generation: value?.generation ?? 0 };
}
