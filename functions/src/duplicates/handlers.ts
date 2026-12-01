// Raw callable handlers for tests (not exported from the functions entry point).
import { getDuplicateCandidatesDef } from "./candidates";
import { acknowledgeScanResultDef, confirmNotDuplicateDef } from "./confirm";
import { deleteMerchantAliasDef, listMerchantAliasesDef, upsertMerchantAliasDef } from "./aliases";
import { checkOwnDuplicatesDef } from "./ownCheck";
import { getDuplicateComparisonDef } from "./ownCompare";

export const duplicatesHandlers = {
  getDuplicateCandidates: getDuplicateCandidatesDef.handler,
  confirmNotDuplicate: confirmNotDuplicateDef.handler,
  acknowledgeScanResult: acknowledgeScanResultDef.handler,
  upsertMerchantAlias: upsertMerchantAliasDef.handler,
  listMerchantAliases: listMerchantAliasesDef.handler,
  deleteMerchantAlias: deleteMerchantAliasDef.handler,
  checkOwnDuplicates: checkOwnDuplicatesDef.handler,
  getDuplicateComparison: getDuplicateComparisonDef.handler,
};
