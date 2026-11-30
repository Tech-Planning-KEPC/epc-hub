// Pipeline triggers (design.md 7.2, 7.4): event created → expand; job created → one immediate try;
// mailWorker every 5 minutes → missed events, expired leases (unknown), due retries.
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { REGION, TIME_ZONE } from "../shared/constants";
import { LINK_SIGNING_KEY } from "../lib/links";
import { expandEvent } from "./expand";
import { processJob } from "./send";
import { runMailWorker } from "./worker";
import { MAIL_SEND_SA } from "../lib/serviceAccounts";

// Sending functions read GMAIL_APP_PASSWORD at runtime through the Secret Manager API (numeric version from
// settings/mail.active), so the secret is deliberately NOT bound here (7.2 비밀값 읽는 방식).
const common = { region: REGION, secrets: [LINK_SIGNING_KEY], retry: false, ...(MAIL_SEND_SA ? { serviceAccount: MAIL_SEND_SA } : {}) };

export const onMailEventCreated = onDocumentCreated({ ...common, document: "mailEvents/{eventId}" }, async (e) => {
  await expandEvent(e.params.eventId);
});

export const onMailJobCreated = onDocumentCreated({ ...common, document: "mailJobs/{jobId}" }, async (e) => {
  await processJob(e.params.jobId);
});

export const mailWorker = onSchedule(
  { region: REGION, secrets: [LINK_SIGNING_KEY], schedule: "every 5 minutes", timeZone: TIME_ZONE, timeoutSeconds: 540, ...(MAIL_SEND_SA ? { serviceAccount: MAIL_SEND_SA } : {}) },
  async () => {
    await runMailWorker();
  },
);
