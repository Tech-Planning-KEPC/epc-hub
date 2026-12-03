// nightlySweep mail recovery (7.4, 7.5.1 C) uses the same lease and intent transactions as the task functions.
import { db, Timestamp } from "../lib/firebase";
import { expandEvent } from "./expand";
import { processJob, type ProcessOutcome } from "./send";
import { recoverExpiredLease, runDueMailIntents } from "./intents";
import { resolveRecipients } from "./recipients";
import { reexpandNoRecipientEvents } from "./contract";

const BATCH = 200;

/**
 * Jobs still `sending` after their lease expired (function died, maybe after SMTP accepted it): the shared
 * transactional recovery (intents.recoverExpiredLease) → `unknown` + one resend, or `failed` after the unknown retry.
 * The resend itself is done by processDueJobs right after (or by the intent's task / nightlySweep).
 */
export async function reclaimExpiredLeases(now = Date.now()): Promise<number> {
  const q = await db
    .collection("mailJobs")
    .where("status", "==", "sending")
    .where("leaseExpiresAt", "<=", Timestamp.fromMillis(now))
    .limit(BATCH)
    .get();
  let n = 0;
  for (const d of q.docs) {
    const r = await recoverExpiredLease(d.id, { nowMs: now, leaseId: d.get("leaseId") ?? null });
    if (r.outcome === "unknown" || r.outcome === "failed") n++;
  }
  return n;
}

/** Events the trigger did not expand (e.g. trigger failure). Small grace period so we don't race the trigger. */
export async function expandMissedEvents(now = Date.now(), graceMs = 60_000): Promise<number> {
  const q = await db
    .collection("mailEvents")
    .where("status", "==", "pending")
    .where("createdAt", "<=", Timestamp.fromMillis(now - graceMs))
    .limit(BATCH)
    .get();
  for (const d of q.docs) await expandEvent(d.id);
  return q.size;
}

export async function processDueJobs(now = Date.now()): Promise<Record<ProcessOutcome, number>> {
  const q = await db
    .collection("mailJobs")
    .where("status", "in", ["queued", "retry", "unknown"])
    .where("nextAttemptAt", "<=", Timestamp.fromMillis(now))
    .orderBy("nextAttemptAt")
    .limit(BATCH)
    .get();
  const counts = { sent: 0, retry: 0, failed: 0, cancelled: 0, not_leased: 0, lease_lost: 0 } as Record<ProcessOutcome, number>;
  for (const d of q.docs) counts[await processJob(d.id)]++;
  return counts;
}

/** Types whose no_recipient events can become meaningful again (contract.reexpandNoRecipientEvents rechecks). */
const REEVALUABLE = new Set(["approval_request", "stale_approval_reminder"]);
export const NO_RECIPIENT_WINDOW_DAYS = 30;

/**
 * nightlySweep (7.5.1 C 재평가 대상 no_recipient): no_recipient approval events of the last 30 days whose account now
 * has a verified address are re-expanded (still-meaningful check inside reexpandNoRecipientEvents).
 */
export async function reevaluateNoRecipientEvents(now = Date.now()): Promise<{ events: number; accounts: number; reexpandedAccounts: number }> {
  const q = await db
    .collection("mailEvents")
    .where("status", "==", "no_recipient")
    .where("createdAt", ">=", Timestamp.fromMillis(now - NO_RECIPIENT_WINDOW_DAYS * 86400_000))
    .limit(500)
    .get();
  const accounts = new Set<string>();
  for (const d of q.docs) {
    if (!REEVALUABLE.has(String(d.get("type")))) continue;
    for (const id of (d.get("noRecipientAccountIds") as string[] | undefined) ?? []) accounts.add(id);
  }
  let reexpandedAccounts = 0;
  for (const accountId of accounts) {
    const r = await resolveRecipients([{ kind: "account", accountId, holderRound: 0 }], { ignoreHolderRound: true });
    if (r.addresses.length === 0) continue;
    await reexpandNoRecipientEvents(accountId);
    reexpandedAccounts++;
  }
  return { events: q.size, accounts: accounts.size, reexpandedAccounts };
}

/** Recovery of missed events, due jobs and their intents, and eligible no-recipient events. */
export async function runMailSweep(now = Date.now()) {
  const reclaimed = await reclaimExpiredLeases(now);
  const expanded = await expandMissedEvents(now);
  const noRecipient = await reevaluateNoRecipientEvents(now);
  const intents = await runDueMailIntents(Date.now());
  const processed = await processDueJobs(Date.now());
  return { reclaimed, expanded, noRecipient, intents, processed };
}
