// CONTRACT (owner: mail module).
import { STAGE_STATUS, type Stage } from "../shared/constants";
import type { Claim, MailEvent, UserAccount } from "../shared/types";
import { db, FieldValue } from "../lib/firebase";
import { expandEvent } from "./expand";

/** Only approval requests (and stale reminders) are still meaningful later (design 7.2 step 4 no_recipient). */
const REEXPANDABLE = new Set(["approval_request", "stale_approval_reminder"]);

async function stillMeaningful(ev: MailEvent, accountId: string): Promise<boolean> {
  if (!REEXPANDABLE.has(ev.type) || !ev.claimId) return false;
  const spec = ev.to.find((r) => r.kind === "account" && r.accountId === accountId);
  if (!spec || spec.kind !== "account") return false;
  const [u, c] = await Promise.all([db.doc(`users/${accountId}`).get(), db.doc(`claims/${ev.claimId}`).get()]);
  const user = u.data() as UserAccount | undefined;
  const claim = c.data() as Claim | undefined;
  if (!user || user.status !== "active" || user.holderRound !== spec.holderRound) return false;
  if (!claim) return false;
  if (ev.type === "stale_approval_reminder") return (claim.currentAssigneeIds ?? []).includes(accountId);
  const d = ev.data as { stage?: Stage; round?: number };
  return (
    !!d.stage &&
    claim.assignee?.accountId === accountId &&
    claim.assignee.stage === d.stage &&
    claim.status === STAGE_STATUS[d.stage] &&
    (d.round == null || claim.round === d.round)
  );
}

/**
 * Called by the accounts module after a notify email becomes verified (design 7.2 no_recipient):
 * re-expand this account's `no_recipient` events that are still meaningful (e.g. approval requests where the
 * account is still the assignee). Safe to call repeatedly.
 */
export async function reexpandNoRecipientEvents(accountId: string): Promise<void> {
  const q = await db
    .collection("mailEvents")
    .where("status", "==", "no_recipient")
    .where("noRecipientAccountIds", "array-contains", accountId)
    .limit(100)
    .get();
  for (const d of q.docs) {
    const ev = d.data() as MailEvent;
    if (!(await stillMeaningful(ev, accountId))) continue;
    // Put back to pending only if still no_recipient (a concurrent call may have done it already).
    const reopened = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data() as MailEvent | undefined;
      if (cur?.status !== "no_recipient") return false;
      tx.update(d.ref, { status: "pending", reexpandedAt: FieldValue.serverTimestamp() });
      return true;
    });
    if (!reopened) continue;
    // New jobs are sent by onMailJobCreated (or mailWorker); existing job ids are never re-created.
    await expandEvent(d.id);
  }
}
