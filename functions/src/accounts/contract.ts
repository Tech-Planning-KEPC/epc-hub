// CONTRACT (owner: accounts module). Used by codes module when a committee/department is created (design 4.2, 9.1).
import type { Transaction } from "firebase-admin/firestore";
import type { AccountType } from "../shared/constants";

export interface PositionAccountSpec {
  accountId: string; // e.g. "new-life-evangelism", "evangelism-chair"
  accountType: Exclude<AccountType, "admin">;
  scopeCode: string | null;
  label: string; // e.g. "새생명전도부 부장"
}

export interface EnsurePrep {
  exists: boolean;
  /** Creates users/{accountId} as `unregistered` with initial-login window (9.1, 9.2) if missing. No-op if exists. */
  commit(tx: Transaction, actor: { accountId: string; authUid: string } | "system"): void;
}

/** Reads users/{accountId}. Call before any writes in the transaction. */
export async function prepareEnsurePositionAccount(tx: Transaction, spec: PositionAccountSpec): Promise<EnsurePrep> {
  void tx;
  void spec;
  throw new Error("prepareEnsurePositionAccount: not implemented yet (accounts module)");
}
