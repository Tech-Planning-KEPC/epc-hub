// Cloud Functions entry point. Each module owns its folder and re-exports its functions from its index.ts.
import { setGlobalOptions } from "firebase-functions/v2";
import { REGION } from "./shared/constants";
import { RUNTIME_SA } from "./lib/serviceAccounts";

setGlobalOptions({ region: REGION, maxInstances: 10, ...(RUNTIME_SA ? { serviceAccount: RUNTIME_SA } : {}) });

export * from "./accounts";
export * from "./codes";
export * from "./claimant";
export * from "./claims";
export * from "./payments";
export * from "./mail";
export * from "./jobs";
export * from "./duplicates";
export * from "./ocr";
export { listMySignatures, saveMySignature, deleteMySignature, setMySignatureConsent, extractMySignature, configureSignatureAi, signatureInfer } from "./signatures";
