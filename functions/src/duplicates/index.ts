// duplicates module (design 6.8): reservation contract (reserve.ts), reference-candidate scan job,
// finance comparison screen functions, merchant aliases.
import { getDuplicateCandidatesDef } from "./candidates";
import { acknowledgeScanResultDef, confirmNotDuplicateDef } from "./confirm";
import { deleteMerchantAliasDef, listMerchantAliasesDef, upsertMerchantAliasDef } from "./aliases";

export const getDuplicateCandidates = getDuplicateCandidatesDef.fn;
export const confirmNotDuplicate = confirmNotDuplicateDef.fn;
export const acknowledgeScanResult = acknowledgeScanResultDef.fn;
export const upsertMerchantAlias = upsertMerchantAliasDef.fn;
export const listMerchantAliases = listMerchantAliasesDef.fn;
export const deleteMerchantAlias = deleteMerchantAliasDef.fn;
export { computeReceiptFingerprints } from "./scan";

