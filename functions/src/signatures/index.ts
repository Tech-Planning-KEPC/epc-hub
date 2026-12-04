import { listMySignaturesDef, saveMySignatureDef, deleteMySignatureDef } from "./library";
import { setMySignatureConsentDef, extractMySignatureDef, configureSignatureAiDef } from "./extraction";

export const listMySignatures = listMySignaturesDef.fn;
export const saveMySignature = saveMySignatureDef.fn;
export const deleteMySignature = deleteMySignatureDef.fn;
export const setMySignatureConsent = setMySignatureConsentDef.fn;
export const extractMySignature = extractMySignatureDef.fn;
export const configureSignatureAi = configureSignatureAiDef.fn;
export { signatureInfer } from "./infer";
