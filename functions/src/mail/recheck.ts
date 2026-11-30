// "Is this mail still meaningful?" — checked right before sending (design.md 7.2 step 3).
import { STAGE_STATUS, type Stage } from "../shared/constants";
import type { Claim, MailEvent, Payment } from "../shared/types";
import type { MailSettings } from "./config";
import type { AddressSource } from "./recipients";
import { stillVerified } from "./recipients";

export interface JobDoc {
  eventId: string;
  type: string;
  claimId: string | null;
  paymentId: string | null;
  address: string;
  role: "to" | "cc";
  source: AddressSource;
  status: "queued" | "sending" | "retry" | "unknown" | "sent" | "failed" | "cancelled";
  attempts: number;
  leaseId: string | null;
  unknownRetried: boolean;
}

export interface SendContext {
  event: MailEvent;
  claim: Claim | null;
  payment: Payment | null;
  mail: MailSettings;
}

/** Returns null when the mail should still go out, or a reason code for `cancelled`. */
export async function cancelReason(job: JobDoc, ctx: SendContext): Promise<string | null> {
  const { event, claim, payment } = ctx;
  const d = (event.data ?? {}) as Record<string, any>;

  // Any address that came from an account must still be a verified address of that account (same holder round).
  if (job.source.accountId) {
    const ok = await stillVerified(job.source.accountId, job.source.holderRound, job.address);
    if (!ok) return "address_no_longer_verified";
  }

  switch (event.type) {
    case "approval_request": {
      if (!claim) return "claim_missing";
      const stage = d.stage as Stage;
      if (claim.status !== STAGE_STATUS[stage]) return "stage_changed";
      if (d.round != null && claim.round !== d.round) return "round_changed";
      if (job.role === "to" && job.source.kind === "account" && claim.assignee?.accountId !== job.source.accountId) {
        return "assignee_changed";
      }
      if (claim.assignee?.stage !== stage) return "stage_changed";
      return null;
    }
    case "stale_approval_reminder":
      if (!claim) return "claim_missing";
      if (job.source.accountId && !(claim.currentAssigneeIds ?? []).includes(job.source.accountId)) return "assignee_changed";
      return null;
    case "finance_review_request":
      return claim && claim.status !== "finance_review" ? "stage_changed" : null;
    case "claim_rejected":
    case "claim_reject_reminder_30":
    case "claim_autocancel_warning_83":
    case "claim_restored":
      if (!claim) return "claim_missing";
      if (claim.status !== "rejected") return "status_changed";
      if (d.round != null && claim.round !== d.round) return "round_changed";
      return null;
    case "check_sent":
    case "deposit_reminder":
      if (!payment) return "payment_missing";
      return payment.status === "sent" ? null : "payment_not_sent";
    case "mail_sender_test": {
      const changeId = (d.link?.payload ?? {}).changeId;
      return ctx.mail.pending?.changeId === changeId ? null : "change_superseded";
    }
    default:
      return null;
  }
}
