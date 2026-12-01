// duplicates module (design 6.8): reservation contract (reserve.ts), reference-candidate scan job,
// finance comparison screen functions, merchant aliases.
import { getDuplicateCandidatesDef } from "./candidates";
import { acknowledgeScanResultDef, confirmNotDuplicateDef } from "./confirm";
import { deleteMerchantAliasDef, listMerchantAliasesDef, upsertMerchantAliasDef } from "./aliases";
import { checkOwnDuplicatesDef } from "./ownCheck";
import { getDuplicateComparisonDef } from "./ownCompare";

export const getDuplicateCandidates = getDuplicateCandidatesDef.fn;
export const confirmNotDuplicate = confirmNotDuplicateDef.fn;
export const acknowledgeScanResult = acknowledgeScanResultDef.fn;
export const upsertMerchantAlias = upsertMerchantAliasDef.fn;
export const listMerchantAliases = listMerchantAliasesDef.fn;
export const deleteMerchantAlias = deleteMerchantAliasDef.fn;
// 6.10 own-claim duplicate check (claimant) and 8.2 side-by-side comparison (approvers).
export const checkOwnDuplicates = checkOwnDuplicatesDef.fn;
export const getDuplicateComparison = getDuplicateComparisonDef.fn;
export { computeReceiptFingerprints } from "./scan";

