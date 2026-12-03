// dailyJobs tasks (design.md 7.4, 6.3, 6.4, 6.7, 7.1, 9.5, 9.11). Every task finds work as "deadline <= today and
// not processed yet" and dedupes mail with day-unit keys (jobs/mail.enqueueOnce), so re-runs never double-send.
import { logger } from "firebase-functions/v2";
import { db, Timestamp } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { sendDueDepositReminders } from "../payments/jobs";
import { escalateStaleRegistrations, expireStaleRegistrations } from "../accounts/registration";
import { findStuckCredentialOps } from "../accounts/alerts";
import { processScanJob } from "../duplicates/scan";
import type { Claim, Committee, Department, UserAccount } from "../shared/types";
import { coarseCutoffMs, daysSince } from "./days";
import { enqueueOnce, mailEventExists } from "./mail";
import { processRejectedClaims } from "./rejected";
import { missingScanJobs } from "./scanJobs";
import { reprocessOcrStatEvents } from "../ocr/stats";
import { eachIsolated, PartialFailure, type JobCtx, type Task } from "./runner";
import { expireRedirects, releaseUnavailableRedirects } from "../claims/redirect";
import { isProcessableAccount } from "../accounts/processable";

export const STALE_APPROVAL_DAYS = 7;
export const CHECK_PENDING_OVERDUE_DAYS = 14;
export const SCAN_STUCK_MS = 3600_000;

const ADMINS_OPS = [{ kind: "admins" as const }, { kind: "ops" as const }];
const userRef = (id: string) => db.doc(`users/${id}`);

// ---------- deposit reminders (6.4) ----------

export async function depositReminders(ctx: JobCtx) {
  const r = await sendDueDepositReminders(ctx.today);
  return { sent: r.sent };
}

// ---------- stale approvals (7.4: 7일 넘게 멈춘 결재 재알림, 주 1회) ----------

export const staleApprovalKey = (claimId: string, c: Pick<Claim, "round">, stage: string, sinceMs: number, week: number) =>
  `stale_approval_reminder:${claimId}:${c.round}:${stage}:${sinceMs}:w${week}`;

export async function staleApprovalReminders(ctx: JobCtx) {
  const snap = await db
    .collection("claims")
    .where("status", "in", ["dept_review", "chair_review"])
    .where("assignee.since", "<=", Timestamp.fromMillis(coarseCutoffMs(ctx.nowMs, STALE_APPROVAL_DAYS)))
    .get();
  const out = { candidates: snap.size, sent: 0, failed: 0 };
  out.failed = await eachIsolated(snap.docs, async (d) => {
    const c = d.data() as Claim;
    const a = c.assignee;
    if (!a?.accountId || a.role === "admin_queue") return;
    const sinceMs = a.since.toMillis();
    const days = daysSince(sinceMs, ctx.today);
    if (days < STALE_APPROVAL_DAYS) return;
    const key = staleApprovalKey(d.id, c, a.stage, sinceMs, Math.floor(days / 7));
    const sent = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(d.ref)).data() as Claim | undefined;
      const exists = await mailEventExists(tx, key);
      const ca = cur?.assignee;
      if (exists || !cur || cur.status !== c.status || cur.round !== c.round) return false;
      if (!ca || ca.accountId !== a.accountId || ca.since.toMillis() !== sinceMs) return false;
      const u = (await tx.get(userRef(a.accountId!))).data() as UserAccount | undefined;
      enqueueMail(tx, {
        type: "stale_approval_reminder",
        claimId: d.id,
        to: [{ kind: "account", accountId: a.accountId!, holderRound: u?.holderRound ?? 0 }],
        data: { claimNo: cur.claimNo, days },
        dedupeKey: key,
      });
      return true;
    });
    if (sent) out.sent++;
  });
  if (out.failed) throw new PartialFailure(`${out.failed} stale approval reminder(s) failed`, out);
  return out;
}

// ---------- check_pending over 14 days (7.4) ----------

export async function checkPendingOverdue(ctx: JobCtx) {
  const snap = await db
    .collection("claims")
    .where("status", "==", "check_pending")
    .where("assignee.since", "<=", Timestamp.fromMillis(coarseCutoffMs(ctx.nowMs, CHECK_PENDING_OVERDUE_DAYS + 1)))
    .get();
  const count = snap.docs.filter((d) => {
    const since = (d.data() as Claim).assignee?.since?.toMillis?.();
    return typeof since === "number" && daysSince(since, ctx.today) > CHECK_PENDING_OVERDUE_DAYS;
  }).length;
  if (!count) return { count, sent: false };
  const sent = await enqueueOnce({
    type: "check_pending_overdue",
    to: [{ kind: "role", role: "finance" }],
    data: { count },
    dedupeKey: `check_pending_overdue:${ctx.today}`,
  });
  return { count, sent };
}

// ---------- admin queue and "no finance handler" alarms (6.7, Q25; 매일) ----------

export async function adminQueueAlarms(ctx: JobCtx) {
  const snap = await db.collection("claims").where("status", "==", "chair_review").where("assignee.role", "==", "admin_queue").get();
  const out = { queued: snap.size, sent: 0, failed: 0 };
  out.failed = await eachIsolated(snap.docs, async (d) => {
    const c = d.data() as Claim;
    const since = c.assignee?.since?.toMillis?.() ?? 0;
    const days = daysSince(since, ctx.today);
    if (days < 1) return; // approveClaim already sent admin_queue_entered on the day it entered
    const ok = await enqueueOnce({
      type: "admin_queue_entered",
      claimId: d.id,
      to: ADMINS_OPS,
      data: { claimNo: c.claimNo, committeeName: c.committeeName, days },
      dedupeKey: `admin_queue_daily:${d.id}:${ctx.today}`,
    });
    if (ok) out.sent++;
  });
  if (out.failed) throw new PartialFailure(`${out.failed} admin queue alarm(s) failed`, out);
  return out;
}

/** 9.14.10 C: finance accounts that can process right now (active, linked login, no forced password change). */
export async function processableFinanceCount(): Promise<number> {
  const q = await db.collection("users").where("accountType", "==", "finance").where("status", "==", "active").get();
  const ok = await Promise.all(q.docs.map((d) => isProcessableAccount(d.id)));
  return ok.filter(Boolean).length;
}

export async function lastFinanceAlarm(ctx: JobCtx) {
  const f = (await db.doc("roles/finance").get()).data() as { openWork?: number } | undefined;
  const openWork = f?.openWork ?? 0;
  // Head count by the "can process" criterion, not the roles/finance counter (9.14.10 C).
  const active = openWork > 0 ? await processableFinanceCount() : 0;
  if (active > 0 || openWork <= 0) return { activeAccounts: active, openWork, sent: false };
  const sent = await enqueueOnce({
    type: "last_finance_quarantined",
    to: ADMINS_OPS,
    data: { openWork },
    dedupeKey: `last_finance_quarantined:${ctx.today}`,
  });
  return { activeAccounts: active, openWork, sent };
}

// ---------- claims waiting on an unregistered leader with no redirect (6.3, 7.1: 부서·날짜별 하루 1번) ----------

export async function unregisteredLeaderNotices(ctx: JobCtx) {
  const snap = await db.collection("claims").where("status", "==", "dept_review").get();
  // deptCode -> (assigned accountId -> waiting claims)
  const byDept = new Map<string, Map<string, number>>();
  for (const d of snap.docs) {
    const c = d.data() as Claim;
    const acc = c.assignee?.accountId;
    if (!acc || c.assignee?.via === "redirect") continue;
    const m = byDept.get(c.departmentCode) ?? new Map<string, number>();
    m.set(acc, (m.get(acc) ?? 0) + 1);
    byDept.set(c.departmentCode, m);
  }
  const out = { departments: byDept.size, sent: 0, failed: 0 };
  out.failed = await eachIsolated([...byDept.entries()], async ([deptCode, waiting]) => {
    const key = `unregistered_leader:${deptCode}:${ctx.today}`; // same key as claims/routing.ts
    const sent = await db.runTransaction(async (tx) => {
      const exists = await mailEventExists(tx, key);
      const dept = (await tx.get(db.doc(`departments/${deptCode}`))).data() as Department | undefined;
      const count = dept?.leaderId ? (waiting.get(dept.leaderId) ?? 0) : 0;
      if (exists || !dept || !count || dept.redirect) return false;
      const leader = (await tx.get(userRef(dept.leaderId!))).data() as UserAccount | undefined;
      if (!leader || leader.status === "active") return false;
      const committee = (await tx.get(db.doc(`committees/${dept.committeeCode}`))).data() as Committee | undefined;
      const chair = committee?.chairId ? ((await tx.get(userRef(committee.chairId))).data() as UserAccount | undefined) : undefined;
      enqueueMail(tx, {
        type: "unregistered_leader_pending",
        to: chair && chair.status === "active" ? [{ kind: "account", accountId: chair.accountId, holderRound: chair.holderRound }] : [{ kind: "ops" }],
        cc: [{ kind: "admins" }],
        data: { departmentName: dept.name, deptCode, count },
        dedupeKey: key,
      });
      return true;
    });
    if (sent) out.sent++;
  });
  if (out.failed) throw new PartialFailure(`${out.failed} unregistered leader notice(s) failed`, out);
  return out;
}

// ---------- redirects: 끝나는 날 and unavailable targets (9.14.1, 9.14.10 F) ----------

/** expireRedirects: 끝나는 날이 된 리다이렉트 해제 (되돌리기 항상 켬); also releases redirects whose target cannot process. */
export async function redirectExpiry(ctx: JobCtx) {
  const exp = await expireRedirects(ctx.nowMs);
  const un = await releaseUnavailableRedirects();
  const out = { expired: exp.expired.length, targetUnavailable: un.released.length, failed: exp.failed + un.failed };
  if (out.failed) throw new PartialFailure(`${out.failed} redirect release(s) failed`, out);
  return out;
}

// ---------- registration requests (9.5) ----------

export async function registrations(ctx: JobCtx) {
  const escalated = await escalateStaleRegistrations(ctx.nowMs);
  const expired = await expireStaleRegistrations(ctx.nowMs);
  return { escalated, expired };
}

// ---------- stuck credential ops (9.11 정리에 계속 실패하면 관리자에게 알린다) ----------

/** Finder from accounts/alerts.ts (open past expiry, or stray attempts not closed long after the op ended). */
export async function credentialOpsStuck(ctx: JobCtx) {
  const { count } = await findStuckCredentialOps(new Date(ctx.nowMs));
  if (!count) return { count: 0, sent: false };
  const sent = await enqueueOnce({
    type: "credential_op_stuck",
    to: [{ kind: "admins" }],
    data: { count },
    dedupeKey: `credential_op_stuck:${ctx.today}`,
  });
  return { count, sent };
}

// ---------- mail failures summary (7.1 발송 실패가 쌓임; 매일) ----------

export async function mailFailuresSummary(ctx: JobCtx) {
  const agg = await db.collection("mailJobs").where("status", "==", "failed").count().get();
  const count = agg.data().count;
  if (!count) return { count, sent: false };
  const sent = await enqueueOnce({ type: "mail_failures_summary", to: ADMINS_OPS, data: { count }, dedupeKey: `mail_failures_summary:${ctx.today}` });
  return { count, sent };
}

// ---------- duplicate scan jobs stuck in queued/running for over an hour (6.8) ----------

export async function stuckScanJobs(ctx: JobCtx) {
  const snap = await db.collection("scanJobs").where("status", "in", ["queued", "running"]).get();
  const out = { stuck: 0, processed: 0, stillFailing: 0 };
  for (const d of snap.docs) {
    const t = ((d.get("startedAt") ?? d.get("createdAt")) as Timestamp | undefined)?.toMillis() ?? 0;
    if (ctx.nowMs - t < SCAN_STUCK_MS) continue;
    out.stuck++;
    try {
      await processScanJob(d.id);
      out.processed++;
    } catch (e) {
      // processScanJob throws while attempts remain (it re-queues the job); the next run tries again.
      out.stillFailing++;
      logger.warn("stuck scan job still failing", { jobId: d.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

// ---------- auto-read statistics events not processed by the trigger (6.9.7) ----------

export async function ocrStatEventsReprocess(ctx: JobCtx) {
  const out = await reprocessOcrStatEvents(ctx.nowMs);
  if (out.failed) throw new PartialFailure(`${out.failed} ocr stat event(s) failed`, out);
  return out;
}

export const DAILY_TASKS: Task[] = [
  { name: "depositReminders", run: depositReminders },
  { name: "rejectedClaims", run: processRejectedClaims },
  { name: "staleApprovals", run: staleApprovalReminders },
  { name: "checkPendingOverdue", run: checkPendingOverdue },
  // Before the leader notices: an expired redirect's claims return first.
  { name: "expireRedirects", run: redirectExpiry },
  { name: "unregisteredLeaders", run: unregisteredLeaderNotices },
  { name: "adminQueue", run: adminQueueAlarms },
  { name: "lastFinance", run: lastFinanceAlarm },
  { name: "registrations", run: registrations },
  { name: "credentialOpsStuck", run: credentialOpsStuck },
  { name: "mailFailuresSummary", run: mailFailuresSummary },
  { name: "missingScanJobs", run: missingScanJobs },
  { name: "stuckScanJobs", run: stuckScanJobs },
  // 6.9.7: auto-read statistics events left unprocessed for over 10 minutes (the trigger failed or never ran).
  { name: "ocrStatEvents", run: ocrStatEventsReprocess },
];
