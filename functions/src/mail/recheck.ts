// "Is this mail still meaningful?" — checked right before sending (design.md 7.2 step 3).
import { STAGE_STATUS, type Stage } from "../shared/constants";
import type { Claim, Department, MailEvent, Payment, UserAccount } from "../shared/types";
import { db } from "../lib/firebase";
import type { MailSettings } from "./config";
import type { AddressSource } from "./recipients";
import { stillVerified } from "./recipients";
import { securityCodeCancelReason } from "../accounts/securityMail";
import { registrationLinkCancelReason } from "../accounts/registration";
import { problemReportDestination } from "../lib/problemReportPolicy";
import type { DraftDoc } from "../claimant/types";
import { isProcessableAccount } from "../accounts/processable";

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
  /** Values recomputed at send time that override event data in the template (e.g. a live count). */
  live?: Record<string, unknown>;
}

/** Mail types whose event data carries a one-time code; the code is scrubbed once the event is done (10.x). */
export const CODE_TYPES: ReadonlySet<string> = new Set([
  "claimant_email_code",
  "notify_email_code",
  // accounts security codes (7.1 보안용 확인 메일, 9.2, 9.13)
  "initial_login_code",
  "login_email_recheck_code",
  // 9.14 codes (registration email codes use notify_email_code with purpose "registration")
  "must_change_code",
  "self_reset_code",
  "login_alias_code",
]);

/**
 * Claims still waiting on a department's (unregistered) leader account: dept_review assigned to it (6.3).
 * Two equality filters only, served by single-field indexes.
 */
export async function waitingOnLeader(leaderId: string): Promise<number> {
  const agg = await db
    .collection("claims")
    .where("status", "==", "dept_review")
    .where("assignee.accountId", "==", leaderId)
    .count()
    .get();
  return agg.data().count;
}

/** Returns null when the mail should still go out, or a reason code for `cancelled`. */
export async function cancelReason(job: JobDoc, ctx: SendContext): Promise<string | null> {
  const { event, claim, payment } = ctx;
  const d = (event.data ?? {}) as Record<string, any>;

  // Any address that came from an account must still be a verified address of that account (same holder round).
  if (job.source.accountId) {
    const ok = await stillVerified(job.source.accountId, job.source.holderRound, job.address);
    if (!ok) {
      if (event.type === "approved_claim_withdrawn" || event.type === "approved_claim_resubmitted") {
        const account = await db.doc("users/" + job.source.accountId).get();
        if (account.get("holderRound") !== job.source.holderRound) return "holder_changed";
      }
      return "address_no_longer_verified";
    }
  }

  switch (event.type) {
    case "signature_outage_reminder": {
      const mode = await db.doc("settings/signature").get();
      if (mode.get("mode") !== "outage" || mode.get("generation") !== d.generation) return "signature_mode_changed";
      ctx.live = { ...ctx.live, unsignedApprovals: mode.get("unsignedApprovals") ?? 0 };
      return null;
    }
    case "approval_request": {
      if (!claim) return "claim_missing";
      const stage = d.stage as Stage;
      if (claim.status !== STAGE_STATUS[stage]) return "stage_changed";
      if (d.round != null && claim.round !== d.round) return "round_changed";
      if (job.role === "to" && job.source.kind === "account" && claim.assignee?.accountId !== job.source.accountId) {
        return "assignee_changed";
      }
      if (claim.assignee?.stage !== stage) return "stage_changed";
      // 9.14.10 C: approval mails go only to accounts that can process the claim right now.
      if (job.role === "to" && job.source.kind === "account" && job.source.accountId && !(await isProcessableAccount(job.source.accountId))) {
        return "assignee_not_processable";
      }
      // 8.2: own-claim duplicate suspicion is shown as a marker only (no previous claim number, amount or image).
      if ((claim.duplicateWarnings ?? []).some((w) => w.kind === "own_strong" || w.kind === "own_weak")) {
        ctx.live = { ...(ctx.live ?? {}), ownDupSuspect: true };
      }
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
    case "problem_report": {
      if (typeof d.reportId !== "string" || !/^d_[A-Za-z0-9_-]{10,40}$/.test(d.reportId)) return "report_missing";
      const [report, settings] = await Promise.all([
        db.doc("problemReports/" + d.reportId).get(),
        db.doc("settings/mail").get(),
      ]);
      if (!report.exists || (report.get("expiresAt")?.toMillis?.() ?? 0) <= Date.now()) return "report_expired";
      const destination = problemReportDestination(settings.data());
      if (!destination || destination.address !== job.address || destination.version !== d.destinationVersion) return "report_config_error";
      ctx.live = { reportNumber: report.get("reportNumber"), text: report.get("text"), email: report.get("email"), device: report.get("device") };
      return null;
    }
    case "claimant_email_code": {
      if (!d.code) return "code_scrubbed";
      if (d.purpose !== "report") return null;
      if (typeof d.reportDraftId !== "string" || !/^d_[A-Za-z0-9_-]{10,40}$/.test(d.reportDraftId)) return "report_code_stale";
      const draft = await db.doc("drafts/" + d.reportDraftId).get();
      if (draft.get("kind") !== "report" || draft.get("status") !== "open" ||
          draft.get("reportCodeGeneration") !== d.generation ||
          draft.get("emailCode.email")?.toLowerCase() !== job.address ||
          (draft.get("emailCode.expiresAt")?.toMillis?.() ?? 0) <= Date.now()) return "report_code_stale";
      return null;
    }
    case "notify_email_code":
    case "must_change_code":
    case "login_alias_code":
      // The code is removed from the event once it is done; a later retry must not send an empty code.
      return d.code ? null : "code_scrubbed";
    case "self_reset_code": {
      if (!d.code) return "code_scrubbed";
      // 9.14.8: the request must still be the account's current self reset request, still waiting for its code.
      const requestId = typeof d.requestId === "string" ? d.requestId : "";
      const accountId = typeof d.accountId === "string" ? d.accountId : "";
      if (!requestId || !accountId) return "request_missing";
      const [ptr, req] = await db.getAll(db.doc(`selfResetAccounts/${accountId}`), db.doc(`selfResets/${requestId}`));
      if (ptr.get("currentRequestId") !== requestId || !req.exists || req.get("accountId") !== accountId) return "request_void";
      if (req.get("status") !== "sent") return "request_void";
      if ((req.get("expiresAt")?.toMillis?.() ?? 0) <= Date.now()) return "request_expired";
      return null;
    }
    case "initial_login_code":
    case "login_email_recheck_code":
      // Fixed address, request still current / pending / unexpired, same login id version and holder round (7.1).
      return securityCodeCancelReason(event.type, d, job.address);
    case "deposit_links_resend": {
      const items = Array.isArray(d.items) ? (d.items as { claimId?: unknown }[]) : [];
      const ids = [...new Set(items.map((i) => i?.claimId).filter((x): x is string => typeof x === "string" && !!x))];
      if (ids.length === 0) return "no_items";
      const snaps = await db.getAll(...ids.map((id) => db.doc(`claims/${id}`)));
      return snaps.some((x) => x.exists) ? null : "claims_missing";
    }
    case "unregistered_leader_pending": {
      // 6.3: recompute right before sending and drop resolved claims; nothing left → cancel.
      const deptCode = typeof d.deptCode === "string" ? d.deptCode : "";
      if (!deptCode) return "department_missing";
      const dept = (await db.doc(`departments/${deptCode}`).get()).data() as Department | undefined;
      if (!dept?.leaderId) return "department_missing";
      const leader = (await db.doc(`users/${dept.leaderId}`).get()).data() as UserAccount | undefined;
      if (leader?.status === "active") return "leader_registered";
      const count = await waitingOnLeader(dept.leaderId);
      if (count === 0) return "already_resolved";
      ctx.live = { ...(ctx.live ?? {}), count };
      return null;
    }
    case "password_reset_link": {
      // 9.7/9.8: the reset request must still be approved with this link number, and an email delivery must
      // still go to a verified notify address of the account (removing the address supersedes the request).
      const pl = (d.link?.payload ?? {}) as { q?: string; k?: number };
      if (!pl.q) return "reset_request_closed";
      const r = (await db.doc(`registrationRequests/${pl.q}`).get()).data() as Record<string, any> | undefined;
      if (!r || r.status !== "approved" || (r.linkNo ?? 0) !== pl.k) return "reset_request_closed";
      if (r.delivery?.kind === "email") {
        const e = await db.doc(`users/${r.accountId}/notifyEmails/${r.delivery.emailId}`).get();
        if (!e.exists || e.get("status") !== "verified" || e.get("email") !== r.delivery.email) return "address_removed";
      }
      return null;
    }
    case "registration_approved":
      // 9.14.10 B: request still approved with this approval generation, before its completion deadline.
      return registrationLinkCancelReason(d);
    case "mail_sender_test": {
      const changeId = (d.link?.payload ?? {}).changeId;
      return ctx.mail.pending?.changeId === changeId ? null : "change_superseded";
    }
    default:
      return null;
  }
}
