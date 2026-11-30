// CONTRACT (owner: mail module).

/**
 * Called by the accounts module after a notify email becomes verified (design 7.2 no_recipient):
 * re-expand this account's `no_recipient` events that are still meaningful (e.g. approval requests where the
 * account is still the assignee). Safe to call repeatedly.
 */
export async function reexpandNoRecipientEvents(accountId: string): Promise<void> {
  void accountId;
  throw new Error("reexpandNoRecipientEvents: not implemented yet (mail module)");
}
