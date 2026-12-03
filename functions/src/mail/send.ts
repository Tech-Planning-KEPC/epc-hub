import { problemReportDestination } from "../lib/problemReportPolicy";
// Step 3 of the pipeline: lease one mailJob, recheck, render, send, record (design.md 7.2 step 3-4).
import type { Claim, MailEvent, Payment } from "../shared/types";
import type { ClaimLinkPurpose } from "../lib/links";
import { randomId } from "../lib/links";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { raiseAlert } from "../lib/opsAlert";
import { getAppSettings, mailMode, sandboxInbox } from "../lib/settings";
import { pacificDate } from "../shared/time";
import { getMailSettings, isValidSenderConfig, MAIL_SETTINGS_REF, type SenderConfig } from "./config";
import { render, type Rendered } from "./layout";
import { mintClaimantLinks, mintOneTimeLink, validClaimantPurposes, type ClaimantLinks } from "./mintLinks";
import { cancelReason, type JobDoc, type SendContext } from "./recheck";
import { classifySendError, nextAttemptAfter } from "./retry";
import { planCodeScrub, TERMINAL_JOB_STATUSES } from "./scrub";
import { hasTemplate, template, type TemplateCtx } from "./templates";
import { getTransportFactory } from "./transport";
import { intentMatches, newIntent, QUEUE, scheduleIntent, type Intent } from "../lib/tasks";

export const LEASE_MS = 5 * 60_000;
/** The lease_check intent runs this long after the lease expires (7.5: "선점 만료 1분 뒤 확인"). */
export const LEASE_CHECK_DELAY_MS = 60_000;
export const DAILY_WARNING_THRESHOLD = 1000;

const CLAIMANT_PURPOSES: Record<string, ClaimLinkPurpose[]> = {
  claim_received: ["view"],
  claim_cancelled: ["view"],
  claim_rejected: ["view", "edit", "cancel"],
  claim_reject_reminder_30: ["view", "edit", "cancel"],
  claim_autocancel_warning_83: ["view", "edit", "cancel"],
  claim_restored: ["view", "edit", "cancel"],
};

export const jobRef = (id: string) => db.doc(`mailJobs/${id}`);

export type ProcessOutcome = "sent" | "retry" | "failed" | "cancelled" | "not_leased" | "lease_lost";

/**
 * Take the lease if the job is due (or `force`). Returns the lease id or null.
 * The lease transaction also writes the lease_check intent (7.5.1 A): expiry + 1 min. It replaces any earlier intent,
 * so an older mail_send task arriving later finds a different gen and does nothing.
 * With `intentGen`, the job must still carry that mail_send intent (a task executor).
 */
async function lease(jobId: string, opts: { force?: boolean; intentGen?: number }): Promise<{ leaseId: string; job: JobDoc; intent: Intent } | null> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(jobRef(jobId));
    const job = snap.data() as (JobDoc & { nextAttemptAt?: Timestamp | null; intentGen?: number }) | undefined;
    if (!job) return null;
    if (!["queued", "retry", "unknown"].includes(job.status)) return null;
    if (opts.intentGen !== undefined && !intentMatches(job, "mail_send", opts.intentGen)) return null;
    const nowMs = Date.now();
    const due = !job.nextAttemptAt || job.nextAttemptAt.toMillis() <= nowMs;
    if (!due && !opts.force) return null;
    const leaseId = randomId(12);
    const expMs = nowMs + LEASE_MS;
    const ni = newIntent(job.intentGen, "lease_check", expMs + LEASE_CHECK_DELAY_MS, leaseId);
    tx.update(jobRef(jobId), {
      status: "sending",
      leaseId,
      leaseExpiresAt: Timestamp.fromMillis(expMs),
      attempts: FieldValue.increment(1),
      ...ni,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { leaseId, job: { ...job, attempts: (job.attempts ?? 0) + 1 }, intent: ni.intent };
  });
}

type Result =
  | { status: "sent"; messageId: string | null }
  | { status: "cancelled"; reason: string }
  | { status: "failed"; code: string }
  | { status: "retry"; code: string; at: Date };

/**
 * Write the result only if our lease is still in place (another worker may have reclaimed an expired lease).
 * `retry` writes the mail_send intent at the backoff time in the same transaction (7.5.1 A); the task is enqueued
 * by the caller after commit. Final states clear the intent (intentGen stays).
 */
async function finish(jobId: string, leaseId: string, job: JobDoc, r: Result): Promise<{ ok: boolean; intent: Intent | null }> {
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(jobRef(jobId))).data() as (JobDoc & { intentGen?: number }) | undefined;
    if (!cur || cur.status !== "sending" || cur.leaseId !== leaseId) return { ok: false, intent: null };

    const today = pacificDate(new Date());
    const counterRef = db.doc(`counters/mail-sent-${today}`);
    const warnKey = `mail_daily_volume:${today}`;
    const warnRef = db.doc(`mailEvents/${warnKey.replace(/[\/]/g, "_")}`);
    const isTest = job.type === "mail_sender_test";
    const [counter, warn, mailSnap, eventSnap, scrub] = await Promise.all([
      r.status === "sent" ? tx.get(counterRef) : Promise.resolve(null),
      r.status === "sent" ? tx.get(warnRef) : Promise.resolve(null),
      isTest ? tx.get(MAIL_SETTINGS_REF()) : Promise.resolve(null),
      isTest ? tx.get(db.doc(`mailEvents/${job.eventId}`)) : Promise.resolve(null),
      TERMINAL_JOB_STATUSES.has(r.status) ? planCodeScrub(tx, job.type, job.eventId, jobId) : Promise.resolve(null),
    ]);

    const base = { leaseId: null, leaseExpiresAt: null, intent: null, updatedAt: FieldValue.serverTimestamp() };
    let nextIntent: Intent | null = null;
    if (r.status === "sent") {
      tx.update(jobRef(jobId), { ...base, status: "sent", sentAt: FieldValue.serverTimestamp(), nextAttemptAt: null, lastError: null });
      const prev = Number(counter?.get("count") ?? 0);
      tx.set(counterRef, { date: today, count: prev + 1, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      if (prev + 1 > DAILY_WARNING_THRESHOLD && !warn?.exists) {
        enqueueMail(tx, { type: "mail_daily_volume_warning", to: [{ kind: "admins" }], data: { count: DAILY_WARNING_THRESHOLD }, dedupeKey: warnKey });
      }
    } else if (r.status === "cancelled") {
      tx.update(jobRef(jobId), { ...base, status: "cancelled", nextAttemptAt: null, lastError: r.reason });
    } else if (r.status === "failed") {
      tx.update(jobRef(jobId), { ...base, status: "failed", nextAttemptAt: null, lastError: r.code });
    } else {
      const ni = newIntent(cur.intentGen, "mail_send", r.at.getTime());
      nextIntent = ni.intent;
      tx.update(jobRef(jobId), { ...base, ...ni, status: "retry", nextAttemptAt: Timestamp.fromDate(r.at), lastError: r.code });
    }

    if (r.status === "cancelled" && r.reason === "holder_changed") {
      tx.update(db.doc("mailEvents/" + job.eventId), { status: "no_recipient", reason: "holder_changed", noRecipientAccountIds: [] });
    }
    if (r.status === "failed" && r.code === "report_config_error") {
      tx.update(db.doc("mailEvents/" + job.eventId), { status: "config_error", reason: r.code });
    }
    // Test mail of a pending sender change: record its outcome on the pending change (same change id only).
    if (isTest && mailSnap && (r.status === "sent" || r.status === "failed")) {
      const changeId = (eventSnap?.get("data.link.payload") ?? {}).changeId;
      if (mailSnap.get("pending.changeId") === changeId) {
        tx.update(MAIL_SETTINGS_REF(), { "pending.testStatus": r.status });
      }
    }
    // Last open job of a code mail is done: remove the code from the event.
    scrub?.();
    return { ok: true, intent: nextIntent };
  });
}

async function loadContext(job: JobDoc): Promise<SendContext | null> {
  const ev = (await db.doc(`mailEvents/${job.eventId}`).get()).data() as MailEvent | undefined;
  if (!ev) return null;
  const [claimSnap, paySnap, mail] = await Promise.all([
    job.claimId ? db.doc(`claims/${job.claimId}`).get() : Promise.resolve(null),
    job.paymentId ? db.doc(`payments/${job.paymentId}`).get() : Promise.resolve(null),
    getMailSettings(),
  ]);
  return {
    event: ev,
    claim: (claimSnap?.data() as Claim | undefined) ?? null,
    payment: (paySnap?.data() as Payment | undefined) ?? null,
    mail,
  };
}

async function claimsById(ids: string[]): Promise<Map<string, Claim>> {
  const out = new Map<string, Claim>();
  const uniq = [...new Set(ids.filter((x) => typeof x === "string" && x))];
  if (uniq.length === 0) return out;
  const snaps = await db.getAll(...uniq.map((id) => db.doc(`claims/${id}`)));
  snaps.forEach((s) => s.exists && out.set(s.id, s.data() as Claim));
  return out;
}

async function paymentsById(ids: string[]): Promise<Map<string, Payment>> {
  const out = new Map<string, Payment>();
  const uniq = [...new Set(ids.filter((x) => typeof x === "string" && x))];
  if (uniq.length === 0) return out;
  const snaps = await db.getAll(...uniq.map((id) => db.doc(`payments/${id}`)));
  snaps.forEach((s) => s.exists && out.set(s.id, s.data() as Payment));
  return out;
}

/** Render the mail for this job. Claimant links are minted here, only for `to` mails (10.3). */
export async function renderJob(job: JobDoc, ctx: SendContext): Promise<Rendered | null> {
  if (job.type === "problem_report") {
    if (!ctx.live) return null;
    const data = ctx.live;
    const subject = "[문제 신고] " + String(data.reportNumber);
    const details = Object.entries((data.device ?? {}) as Record<string, string>).map(([key, value]) => key + ": " + value);
    const text = [
      "이메일 주소 확인됨: " + String(data.email),
      "(이 주소로 코드를 받을 수 있음을 확인했을 뿐, 신원이나 내용을 확인한 것은 아님)",
      "",
      String(data.text),
      ...details,
    ].join("\n");
    return { subject, text, html: "<pre>" + text.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch] ?? ch)) + "</pre>" };
  }
  if (!hasTemplate(job.type)) return null;
  const app = await getAppSettings();
  const base = app.appBaseUrl.replace(/\/+$/, "");
  const data = { ...((ctx.event.data ?? {}) as Record<string, any>), ...(ctx.live ?? {}) };
  const cc = job.role === "cc";
  const tctx: TemplateCtx = { data, cc, base, claimId: job.claimId, links: {}, items: [], depositLink: null, oneTimeLink: null };

  if (!cc) {
    if (ctx.claim && job.claimId && CLAIMANT_PURPOSES[job.type]) {
      tctx.links = mintClaimantLinks(base, job.claimId, ctx.claim, CLAIMANT_PURPOSES[job.type]);
    }
    if ((job.type === "check_sent" || job.type === "deposit_reminder") && ctx.payment && job.paymentId) {
      const ids = ctx.payment.claimIds ?? [];
      const claims = await claimsById(ids);
      tctx.items = ids
        .filter((id) => claims.has(id))
        .map((id) => ({ claimNo: claims.get(id)!.claimNo, links: mintClaimantLinks(base, id, claims.get(id)!, ["view"]) }));
      const depId = job.claimId && claims.has(job.claimId) ? job.claimId : ids.find((id) => claims.has(id));
      if (depId) tctx.depositLink = mintClaimantLinks(base, depId, claims.get(depId)!, ["deposit"], job.paymentId).deposit ?? null;
    }
    if (job.type === "deposit_links_resend" && Array.isArray(data.items)) {
      // Tokens are minted from the CURRENT claim (round, linkVersion, paymentId); requested purposes that are
      // no longer valid (claim moved on since the request) are dropped.
      const items = data.items as { claimId: string; claimNo?: string; purposes?: ClaimLinkPurpose[] }[];
      const claims = await claimsById(items.map((i) => i.claimId));
      const payments = await paymentsById([...claims.values()].map((c) => c.paymentId ?? ""));
      tctx.items = items
        .filter((i) => claims.has(i.claimId))
        .map((i) => {
          const cl = claims.get(i.claimId)!;
          const valid = validClaimantPurposes(cl, cl.paymentId ? (payments.get(cl.paymentId) ?? null) : null);
          const allowed = (Array.isArray(i.purposes) ? i.purposes : ["view" as const]).filter((p) => valid.includes(p));
          const links: ClaimantLinks = mintClaimantLinks(base, i.claimId, cl, allowed, cl.paymentId);
          return { claimNo: cl.claimNo ?? String(i.claimNo ?? ""), links };
        });
    }
    tctx.oneTimeLink = mintOneTimeLink(base, data.link);
  }
  const out = template(job.type)(tctx);
  return render(out.subject, out.blocks, { cc, churchName: app.churchName });
}

function senderFor(job: JobDoc, ctx: SendContext): SenderConfig | null {
  // The test mail of a pending change is sent with the PENDING config only (7.2 시험 메일).
  const cfg = job.type === "mail_sender_test" ? (ctx.mail.pending?.config ?? null) : ctx.mail.active;
  return isValidSenderConfig(cfg) ? cfg : null;
}

/**
 * Process one job: lease → recheck → send → record. Safe to call concurrently (trigger, worker, tasks, sweep, admin
 * retry): only the lease holder sends, and only a matching lease id may write the result.
 * `intentGen`: called by a mail_send intent executor; leases only while the job still carries that intent.
 */
export async function processJob(jobId: string, opts: { force?: boolean; intentGen?: number } = {}): Promise<ProcessOutcome> {
  const l = await lease(jobId, opts);
  if (!l) return "not_leased";
  // After the lease commit: the lease_check task (expiry + 1 min) recovers a send cut off part-way (7.5).
  const leaseCheck = scheduleIntent(jobRef(jobId), QUEUE.mail, l.intent);
  try {
    return await sendLeased(jobId, l.leaseId, l.job);
  } finally {
    await leaseCheck;
  }
}

async function sendLeased(jobId: string, leaseId: string, job: JobDoc): Promise<ProcessOutcome> {
  const done = async (r: Result): Promise<ProcessOutcome> => {
    const f = await finish(jobId, leaseId, job, r);
    if (!f.ok) return "lease_lost";
    if (f.intent) await scheduleIntent(jobRef(jobId), QUEUE.mail, f.intent);
    if (job.type === "problem_report" && r.status === "failed") await raiseAlert("problem_report_delivery", "문제 신고 메일 발송에 실패했습니다.", pacificDate(new Date()));
    return r.status;
  };
  const failOrRetry = (code: string, permanent = false): Promise<ProcessOutcome> => {
    const at = permanent ? null : nextAttemptAfter(job.attempts, new Date());
    return done(at ? { status: "retry", code, at } : { status: "failed", code: permanent ? code : `${code}_retries_exhausted` });
  };

  let ctx: SendContext | null;
  try {
    ctx = await loadContext(job);
  } catch {
    return failOrRetry("context_unavailable");
  }
  if (!ctx) return done({ status: "cancelled", reason: "event_missing" });

  const reason = await cancelReason(job, ctx);
  if (reason === "report_config_error") return done({ status: "failed", code: reason });
  if (reason) return done({ status: "cancelled", reason });
  // Live mode never sends to reserved test domains (RFC 2606/6761: example.*, *.test, *.invalid, *.localhost) so
  // automated checks against a live dev project do not create bounces (7.2 환경 보호).
  if (mailMode() === "live" && isReservedTestAddress(job.address)) return done({ status: "cancelled", reason: "reserved_test_domain" });

  const sender = senderFor(job, ctx);
  if (!sender) return failOrRetry("sender_not_configured");

  let mail: Rendered | null;
  try {
    mail = await renderJob(job, ctx);
  } catch {
    return failOrRetry("render_error");
  }
  if (!mail) return done({ status: "failed", code: "unknown_template" });

  // Sandbox: everything goes to the fixed sandbox inbox, original recipient shown in the subject (7.2 환경 보호).
  const sandbox = job.type !== "problem_report" && mailMode() !== "live";
  const to = sandbox ? sandboxInbox() : job.address;
  const subject = sandbox ? `[시험 발송 · 원래 받는 사람: ${job.address}] ${mail.subject}` : mail.subject;

  let transport;
  try {
    transport = await getTransportFactory()(sender);
  } catch {
    return failOrRetry("secret_unavailable");
  }
  try {
    if (job.type === "problem_report") {
      const day = pacificDate(new Date());
      const admission = await db.runTransaction(async (tx) => {
        const counter = db.doc("counters/problem-report-mail-" + day);
        const [snapshot, currentReport, currentSettings] = await Promise.all([
          tx.get(counter), tx.get(db.doc("problemReports/" + ctx.event.data?.reportId)), tx.get(MAIL_SETTINGS_REF()),
        ]);
        if (!currentReport.exists || (currentReport.get("expiresAt")?.toMillis?.() ?? 0) <= Date.now()) return "expired";
        const destination = problemReportDestination(currentSettings.data());
        if (!destination || destination.address !== to || destination.version !== ctx.event.data?.destinationVersion) return "config";
        const count = Number(snapshot.get("count") ?? 0);
        if (count >= 100) return "limit";
        tx.set(counter, { count: count + 1, expiresAt: Timestamp.fromMillis(Date.now() + 3 * 86400_000) });
        return "ok";
      });
      if (admission === "expired") return done({ status: "cancelled", reason: "report_expired" });
      if (admission === "config") return done({ status: "failed", code: "report_config_error" });
      if (admission === "limit") return failOrRetry("report_daily_limit");
    }
    if (job.type === "claimant_email_code" && ctx.event.data?.purpose === "report") {
      const stale = await cancelReason(job, ctx);
      if (stale) return done({ status: "cancelled", reason: stale });
    }
    const res = await transport.send({ from: { name: sender.fromName, address: sender.fromAddress }, to, subject, text: mail.text, html: mail.html });
    return done({ status: "sent", messageId: res.messageId });
  } catch (e) {
    const c = classifySendError(e);
    return failOrRetry(c.code, c.kind === "permanent");
  }
}

/** Addresses in domains reserved for testing/documentation (RFC 2606, RFC 6761). */
export function isReservedTestAddress(address: string): boolean {
  const domain = String(address).toLowerCase().split("@").pop() ?? "";
  return (
    /(^|\.)example\.(com|net|org)$/.test(domain) ||
    /(^|\.)(test|invalid|localhost|example)$/.test(domain)
  );
}
