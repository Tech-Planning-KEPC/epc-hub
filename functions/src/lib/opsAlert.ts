// Operational alerts (design.md 7.5.1 C). Two independent paths:
//  1. a structured ERROR log line with the fixed label `alert=epc-ops-alert`, for a Cloud Monitoring log-based alert
//     (works even when the mail pipeline itself is the thing that is broken), and
//  2. the existing ops alert mail (job_failed to admins + ops address), deduplicated by key.
//
// Log-based alert filter (Cloud Monitoring → Logs-based alert policy):
//   severity=ERROR AND (labels.alert="epc-ops-alert" OR jsonPayload.alert="epc-ops-alert")
import { logger } from "firebase-functions/v2";
import { db } from "./firebase";
import { enqueueMail } from "./mailEvents";

export const ALERT_LABEL = "epc-ops-alert";

export type AlertKind =
  | "nightly_sweep_missing"
  | "task_enqueue_failures"
  | "mail_waiting"
  | "cleanup_incomplete"
  | "cleanup_previous_incomplete"
  | "problem_report_limit"
  | "problem_report_delivery"
  | "signature_purge_overdue"
  | "live_release_drift";

/** Writes the structured alert log line only (no Firestore access). */
export function logAlert(kind: AlertKind, message: string, details: Record<string, unknown> = {}): void {
  logger.error(`ALERT ${kind}: ${message}`, {
    ...details,
    alert: ALERT_LABEL,
    alertKind: kind,
    "logging.googleapis.com/labels": { alert: ALERT_LABEL, alertKind: kind },
  });
}

/**
 * Raise an alert: log line + ops mail (once per dedupeKey). Never throws (an alert must not break the caller);
 * returns true when the mail was enqueued now.
 */
export async function raiseAlert(kind: AlertKind, message: string, dedupeKey: string, details: Record<string, unknown> = {}): Promise<boolean> {
  logAlert(kind, message, details);
  try {
    const id = `alert:${kind}:${dedupeKey}`;
    const ref = db.collection("mailEvents").doc(id.replace(/[\/]/g, "_"));
    return await db.runTransaction(async (tx) => {
      if ((await tx.get(ref)).exists) return false;
      enqueueMail(tx, {
        type: "job_failed",
        to: [{ kind: "admins" }, { kind: "ops" }],
        data: { job: `alert:${kind}`, error: message.slice(0, 300) },
        dedupeKey: id,
      });
      return true;
    });
  } catch (e) {
    logger.error("could not enqueue alert mail", { kind, error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}
