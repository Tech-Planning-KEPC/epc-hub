/** resetAccounts (9.14.3) per-account result. */
export interface ResetRow {
  accountId: string;
  outcome: "reset" | "skipped" | "failed";
  reason?: string;
  openAssignments?: number;
}

export function accountSelection(rows: ReadonlyArray<{ accountId: string }>, checked: ReadonlySet<string>) {
  const visible = rows.map((row) => row.accountId).filter((accountId) => checked.has(accountId));
  return {
    visible,
    hiddenCount: checked.size - visible.length,
    allVisible: rows.length > 0 && visible.length === rows.length,
  };
}

export function resumableReset(row: ResetRow) {
  return row.outcome === "failed" && (row.reason === "reset_incomplete" || row.reason === "signature_ledger_pending");
}

export function mergeResetResults(previous: ResetRow[], update: ResetRow[]) {
  const updatedById = new Map(update.map((row) => [row.accountId, row]));
  return previous.map((row) => resumableReset(row) ? updatedById.get(row.accountId) ?? row : row);
}
