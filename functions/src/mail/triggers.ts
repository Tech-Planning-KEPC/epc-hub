// Pipeline triggers (design.md 7.2, 7.4, 7.5, 7.5.1): event created → expand; job created → one immediate try;
// mailRetry task queue → mail intents (retry backoff, lease check, admin resend, notBefore);
// mailWorker every 5 minutes → LEGACY (7.5.1 F step 1), removed in the follow-up deploy (see jobs/transition.ts).
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { logger } from "firebase-functions/v2";
import { REGION, TIME_ZONE } from "../shared/constants";
import { LINK_SIGNING_KEY } from "../lib/links";
import { db, FieldValue } from "../lib/firebase";
import { isTransientError } from "../lib/tasks";
import { expandEvent } from "./expand";
import { processJob } from "./send";
import { runMailWorker } from "./worker";
import { runMailIntent, type MailTaskPayload } from "./intents";
import { MAIL_SEND_SA, RUNTIME_SA } from "../lib/serviceAccounts";

// Sending functions read GMAIL_APP_PASSWORD at runtime through the Secret Manager API (numeric version from
// settings/mail.active), so the secret is deliberately NOT bound here (7.2 비밀값 읽는 방식).
const sa = MAIL_SEND_SA ? { serviceAccount: MAIL_SEND_SA } : {};
const common = { region: REGION, secrets: [LINK_SIGNING_KEY], retry: false, ...sa };

/**
 * 7.5.1 F: transient errors are rethrown so the trigger's automatic retry (`retry: true`) runs it again; permanent
 * errors are recorded on the event (status "error" + reason) and the function ends. Expansion is idempotent and
 * only ever adds missing jobs, so a retry never resends.
 */
export async function expandEventFromTrigger(eventId: string, expand: (id: string) => Promise<unknown> = expandEvent): Promise<void> {
  try {
    await expand(eventId);
  } catch (e) {
    if (isTransientError(e)) throw e;
    const reason = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    logger.error("mail event expansion failed permanently", { eventId, reason });
    await db
      .runTransaction(async (tx) => {
        const ref = db.doc(`mailEvents/${eventId}`);
        const cur = await tx.get(ref);
        if (cur.exists && cur.get("status") === "pending") {
          tx.update(ref, { status: "error", errorReason: reason, errorAt: FieldValue.serverTimestamp() });
        }
      })
      .catch(() => undefined);
  }
}

export const onMailEventCreated = onDocumentCreated({ ...common, retry: true, document: "mailEvents/{eventId}" }, async (e) => {
  await expandEventFromTrigger(e.params.eventId);
});

export const onMailJobCreated = onDocumentCreated({ ...common, document: "mailJobs/{jobId}" }, async (e) => {
  await processJob(e.params.jobId);
});

/** Service accounts that enqueue tasks (they also mint the OIDC token, so they need invoker on the task functions). */
export const TASK_INVOKERS = [RUNTIME_SA, MAIL_SEND_SA].filter((x): x is string => !!x);

/**
 * mailRetry queue (7.5): one task per intent, id `{jobId}-{kind}-{gen}`. The executor checks kind + gen (+ leaseId)
 * against the job and otherwise does nothing; it never throws for a stale task (no Cloud Tasks retry needed).
 */
export const mailRetry = onTaskDispatched<MailTaskPayload>(
  {
    region: REGION,
    secrets: [LINK_SIGNING_KEY],
    timeoutSeconds: 300,
    retryConfig: { maxAttempts: 3, minBackoffSeconds: 60 },
    rateLimits: { maxConcurrentDispatches: 5 },
    ...(TASK_INVOKERS.length ? { invoker: TASK_INVOKERS } : {}),
    ...sa,
  },
  async (req) => {
    const out = await runMailIntent(req.data);
    logger.info("mail intent", { path: req.data?.path, kind: req.data?.kind, gen: req.data?.gen, out });
  },
);

// TODO(1.20 F step 3): remove mailWorker after the new task / nightlySweep paths are verified on dev (jobs/transition.ts).
export const mailWorker = onSchedule(
  { region: REGION, secrets: [LINK_SIGNING_KEY], schedule: "every 5 minutes", timeZone: TIME_ZONE, timeoutSeconds: 540, ...sa },
  async () => {
    await runMailWorker();
  },
);
