// Cloud Function exports for 9.14.8 self reset and 9.14.7 login alias changes (kept apart from index.ts edits).
import { completeSelfPasswordResetDef, requestSelfPasswordResetDef, verifySelfPasswordResetDef } from "./selfReset";
import { adminRemoveLoginAliasDef, getMyLoginAliasDef, removeLoginAliasDef, startLoginAliasChangeDef, verifyLoginAliasChangeDef } from "./aliasChange";

export const requestSelfPasswordReset = requestSelfPasswordResetDef.fn;
export const verifySelfPasswordReset = verifySelfPasswordResetDef.fn;
export const completeSelfPasswordReset = completeSelfPasswordResetDef.fn;
export const getMyLoginAlias = getMyLoginAliasDef.fn;
export const startLoginAliasChange = startLoginAliasChangeDef.fn;
export const verifyLoginAliasChange = verifyLoginAliasChangeDef.fn;
export const removeLoginAlias = removeLoginAliasDef.fn;
export const adminRemoveLoginAlias = adminRemoveLoginAliasDef.fn;
