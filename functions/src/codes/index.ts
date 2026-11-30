// codes module: committees / departments / item codes (design.md ch.4, 5.1–5.3, 6.7, 9.9, ch.11).
import { getPublicCodesDef } from "./publicCodes";
import { upsertItemCodeDef, deleteItemCodeDef } from "./itemCodes";
import { adminUpsertCommitteeDef, adminUpsertDepartmentDef } from "./orgs";
import { adminDeactivateDef } from "./deactivate";
import { adminListCodesDef } from "./list";

export const getPublicCodes = getPublicCodesDef.fn;
export const upsertItemCode = upsertItemCodeDef.fn;
export const deleteItemCode = deleteItemCodeDef.fn;
export const adminUpsertCommittee = adminUpsertCommitteeDef.fn;
export const adminUpsertDepartment = adminUpsertDepartmentDef.fn;
export const adminDeactivate = adminDeactivateDef.fn;
export const adminListCodes = adminListCodesDef.fn;

// Handlers (for tests) are exported by each file as `<name>Def.handler`; not re-exported here so the
// deploy entry point only exposes Cloud Functions.
