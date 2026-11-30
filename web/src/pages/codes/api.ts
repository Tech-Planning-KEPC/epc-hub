// Thin wrappers over the codes module's callables.
import { call } from "../../lib/api";
import type { CodeTree, DeactivateResult } from "./types";

export const listCodes = () => call<CodeTree>("adminListCodes", {});

export const createItem = (departmentCode: string, code: string, name: string) =>
  call<{ action: string }>("upsertItemCode", { mode: "create", departmentCode, code, name });
export const updateItem = (code: string, patch: { name?: string; claimable?: boolean; active?: boolean }) =>
  call<{ action: string }>("upsertItemCode", { mode: "update", code, ...patch });
export const deleteItem = (code: string) =>
  call<{ action: "deleted" | "deactivated" | "already_inactive"; usedCount?: number }>("deleteItemCode", { code });

export interface OrgInput {
  mode: "create" | "update";
  code: string;
  name?: string;
  slug?: string;
  claimable?: boolean;
  reactivate?: true;
}
export const upsertCommittee = (input: OrgInput) => call<{ action: string; accountId: string | null }>("adminUpsertCommittee", input);
export const upsertDepartment = (input: OrgInput) => call<{ action: string; accountId: string | null }>("adminUpsertDepartment", input);
export const deactivateOrg = (kind: "committee" | "department", code: string, reason?: string) =>
  call<DeactivateResult>("adminDeactivate", { kind, code, reason: reason || undefined });
