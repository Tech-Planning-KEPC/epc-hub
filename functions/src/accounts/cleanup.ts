// Scheduled cleanup (9.11 정리, 11장): cleanupAuthAccounts and cleanupAnonymousUsers.
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import type { UserRecord } from "firebase-admin/auth";
import { REGION, TIME_ZONE } from "../shared/constants";
import { addDays, pacificDate } from "../shared/time";
import { auth, db, FieldValue, Timestamp } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { loginEmailFor } from "../lib/session";
import { adminsRef, attemptUidRef, authAccountRef, getUserTx, opRef, userRef, type CredentialAttempt, type CredentialOpDoc } from "./model";
import { authOps } from "./authOps";
import { disableRetiredLogin } from "./revoke";
import { quarantineTx } from "./lifecycle";
import { checkChairResetRedirects } from "./reset";
import { scrubDueAddressMails } from "../mail/scrub";
import type { DraftDoc } from "../claimant/types";

export const MISSING_RECHECK_DAYS = 7;
export const ANON_IDLE_DAYS = 30;

export interface CleanupReport {
  opsExpired: number;
  attemptsReclaimed: number;
  usersDeleted: number;
  neverCreated: number;
  retiredDisabled: number;
  emailMismatches: string[];
  investigate: string[];
  failures: number;
  /** 9.14.10 D: reset-mail addresses scrubbed at the 7-day deadline, chair reset/redirect watch mails sent. */
  addressScrubbedEvents: number;
  chairWatchMails: number;
}

/** Is this uid linked to any position account right now? (checked right before deleting, 9.11 정리) */
async function isLinked(uid: string): Promise<boolean> {
  const a = (await authAccountRef(uid).get()).data();
  if (a?.status === "active") return true;
  const q = await db.collection("users").where("authUid", "==", uid).limit(1).get();
  return !q.empty;
}

/** Step 1: expire ops and move every non-winner attempt of a finished/expired op to `reclaiming` (transaction). */
async function reclaimOp(opId: string, nowMs: number): Promise<{ expired: boolean; reclaimed: number }> {
  return db.runTransaction(async (tx) => {
    const op = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    if (!op) return { expired: false, reclaimed: 0 };
    const u = await getUserTx(tx, op.accountId);
    let status = op.status;
    let expired = false;
    if (status === "open") {
      if (op.expiresAt.toMillis() > nowMs) return { expired: false, reclaimed: 0 };
      status = "expired";
      expired = true;
    }
    let reclaimed = 0;
    const attempts = op.attempts.map((a) => {
      if (a.status === "winner" || a.status === "reclaiming") return a;
      reclaimed++;
      return { ...a, status: "reclaiming" as const };
    });
    tx.update(opRef(opId), { status, attempts });
    // 9.11: expiry only clears credentialControl; the current login stays as it was.
    if (expired && u?.credentialControl?.opId === opId) tx.update(userRef(op.accountId), { credentialControl: { epoch: u.credentialControl.epoch, opId: null } });
    if (op.accountType === "admin") {
      for (const a of attempts) if (a.status === "reclaiming") tx.set(authAccountRef(a.uid), { status: "abandoned" }, { merge: true });
    }
    return { expired, reclaimed };
  });
}

/** Step 2: only after `reclaiming`, look the uid up in Auth: delete if present, recheck for 7 days if missing. */
async function processReclaiming(opId: string, nowMs: number, report: CleanupReport) {
  const op = (await opRef(opId).get()).data() as CredentialOpDoc | undefined;
  if (!op) return;
  const updates = new Map<number, Partial<CredentialAttempt>>();
  for (const a of op.attempts) {
    if (a.status !== "reclaiming" || a.closed) continue;
    try {
      if (await authOps.exists(a.uid)) {
        if (await isLinked(a.uid)) continue; // should never happen; leave it for investigation
        await authOps.deleteLoginUser(a.uid);
        updates.set(a.no, { closed: "deleted" });
        report.usersDeleted++;
      } else if (!a.missingSince) {
        updates.set(a.no, { missingSince: Timestamp.fromMillis(nowMs) });
      } else if (nowMs - a.missingSince.toMillis() >= MISSING_RECHECK_DAYS * 86400_000) {
        updates.set(a.no, { closed: "never_created" });
        report.neverCreated++;
      }
    } catch {
      report.failures++;
    }
  }
  await db.runTransaction(async (tx) => {
    const cur = (await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined;
    if (!cur) return;
    const attempts = cur.attempts.map((a) => (updates.has(a.no) ? { ...a, ...updates.get(a.no) } : a));
    const open = attempts.some((a) => a.status !== "winner" && !a.closed);
    tx.update(opRef(opId), { attempts, needsCleanup: cur.status === "open" || open });
  });
}

/** Daily email check (9.11 점검): an active login whose Auth email changed is quarantined; the last admin -> alarm. */
async function checkLoginEmails(report: CleanupReport) {
  const snap = await db.collection("authAccounts").where("status", "==", "active").get();
  const uids = snap.docs.map((d) => d.id);
  for (let i = 0; i < uids.length; i += 100) {
    const res = await auth.getUsers(uids.slice(i, i + 100).map((uid) => ({ uid })));
    for (const u of res.users) {
      if (u.email === loginEmailFor(u.uid)) continue;
      const a = snap.docs.find((d) => d.id === u.uid)!.data();
      report.emailMismatches.push(String(a.accountId));
      const admins = (await adminsRef().get()).data()?.active ?? [];
      const lastAdmin = a.accountType === "admin" && admins.filter((x) => x !== a.accountId).length === 0;
      if (lastAdmin) {
        await alarm(`auth_email_mismatch_last_admin:${a.accountId}`, "운영자 복구(recover-admin)를 즉시 실행해 주세요.");
        continue;
      }
      try {
        const retired = await quarantineTx("system", String(a.accountId), "Auth 이메일 불일치 자동 격리 (9.11 점검)", null);
        await disableRetiredLogin(retired);
        await alarm(`auth_email_mismatch:${a.accountId}`, "자동 격리했습니다.");
      } catch {
        report.failures++;
      }
    }
  }
}

async function alarm(job: string, error: string) {
  await db.runTransaction(async (tx) => {
    enqueueMail(tx, { type: "job_failed", to: [{ kind: "admins" }, { kind: "ops" }], data: { job, error }, dedupeKey: `${job}:${pacificDate(new Date())}` });
  });
}

const isAnonymousUser = (u: UserRecord) => !u.email && (u.providerData?.length ?? 0) === 0;

/** Monthly full reconciliation (9.11 월 1회 전체 대조). Anonymous users are never touched here. */
async function reconcileAll(report: CleanupReport) {
  let pageToken: string | undefined;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const u of page.users) {
      if (isAnonymousUser(u)) continue;
      const a = (await authAccountRef(u.uid).get()).data();
      if (a?.status === "active") continue;
      if (a?.status === "enrolling" && ((a.enrollingUntil as Timestamp | undefined)?.toMillis() ?? 0) > Date.now()) continue;
      const attempt = (await attemptUidRef(u.uid).get()).data();
      let known = !!a && (a.status === "retired" || a.status === "abandoned" || a.status === "enrolling");
      if (attempt) {
        const op = (await opRef(String(attempt.opId)).get()).data() as CredentialOpDoc | undefined;
        const at = op?.attempts.find((x) => x.uid === u.uid);
        if (op?.status === "open" && at && at.status !== "reclaiming") continue; // in progress
        if (at?.status === "winner") continue; // its authAccounts doc decides
        known = known || at?.status === "reclaiming";
      }
      if (!known) {
        report.investigate.push(u.uid);
        await db.doc(`authInvestigations/${u.uid}`).set({ email: u.email ?? null, seenAt: FieldValue.serverTimestamp() }, { merge: true });
        continue;
      }
      if (await isLinked(u.uid)) continue;
      try {
        await authOps.deleteLoginUser(u.uid);
        report.usersDeleted++;
      } catch {
        report.failures++;
      }
    }
    pageToken = page.pageToken;
  } while (pageToken);
  if (report.investigate.length) await alarm("auth_unknown_users", `출처를 알 수 없는 로그인 계정 ${report.investigate.length}개를 조사 목록에 올렸습니다.`);
}

export async function runCleanupAuthAccounts(opts: { nowMs?: number; full?: boolean } = {}): Promise<CleanupReport> {
  const nowMs = opts.nowMs ?? Date.now();
  const report: CleanupReport = { opsExpired: 0, attemptsReclaimed: 0, usersDeleted: 0, neverCreated: 0, retiredDisabled: 0, emailMismatches: [], investigate: [], failures: 0, addressScrubbedEvents: 0, chairWatchMails: 0 };
  const ops = await db.collection("credentialOps").where("needsCleanup", "==", true).get();
  for (const d of ops.docs) {
    try {
      const r = await reclaimOp(d.id, nowMs);
      if (r.expired) report.opsExpired++;
      report.attemptsReclaimed += r.reclaimed;
      await processReclaiming(d.id, nowMs, report);
    } catch {
      report.failures++;
    }
  }
  const retired = await db.collection("authAccounts").where("needsAuthDisable", "==", true).get();
  for (const d of retired.docs) {
    if (await disableRetiredLogin(d.id)) report.retiredDisabled++;
    else report.failures++;
  }
  await checkLoginEmails(report);
  // 9.14.10 D: reset mail addresses past their 7-day deadline; chair resets redirected to one leader yesterday.
  try {
    report.addressScrubbedEvents = (await scrubDueAddressMails(nowMs)).events;
    report.chairWatchMails = await checkChairResetRedirects(addDays(pacificDate(new Date(nowMs)), -1));
  } catch {
    report.failures++;
  }
  const dayOfMonth = Number(pacificDate(new Date(nowMs)).slice(8, 10));
  if (opts.full || dayOfMonth === 1) await reconcileAll(report);
  if (report.failures > 0) await alarm("cleanupAuthAccounts", `정리 실패 ${report.failures}건`);
  return report;
}

/**
 * 9.11 익명 사용자 정리: delete anonymous users whose last sign-in/refresh is 30+ days old and who have no
 * open draft (re-checked right before each delete). Firebase's own anonymous auto-delete stays OFF.
 */
export async function runCleanupAnonymousUsers(opts: { nowMs?: number } = {}): Promise<{ deleted: number; kept: number }> {
  let deleted = 0;
  let kept = 0;
  let pageToken: string | null = null;
  do {
    const r = await cleanupAnonymousUsersPage({ nowMs: opts.nowMs, pageToken, pageSize: 1000 });
    deleted += r.deleted;
    kept += r.kept;
    pageToken = r.nextPageToken;
  } while (pageToken);
  return { deleted, kept };
}

/** One Auth user page of the anonymous cleanup (cleanupJobs step with a resume point, 7.5.1 E). */
export async function cleanupAnonymousUsersPage(opts: { nowMs?: number; pageToken?: string | null; pageSize?: number }): Promise<{ deleted: number; kept: number; nextPageToken: string | null }> {
  const nowMs = opts.nowMs ?? Date.now();
  let deleted = 0;
  let kept = 0;
  const page = await auth.listUsers(opts.pageSize ?? 1000, opts.pageToken ?? undefined);
  for (const u of page.users) {
    if (!isAnonymousUser(u)) continue;
    if (nowMs - lastActivityMs(u) < ANON_IDLE_DAYS * 86400_000) continue;
    if (await hasOpenDraft(u.uid, nowMs)) {
      kept++;
      continue;
    }
    // Re-check right before deleting (9.11): the user may have come back and opened a draft meanwhile.
    const fresh = await auth.getUser(u.uid).catch(() => null);
    if (!fresh || !isAnonymousUser(fresh) || nowMs - lastActivityMs(fresh) < ANON_IDLE_DAYS * 86400_000) continue;
    if (await hasOpenDraft(u.uid, nowMs)) {
      kept++;
      continue;
    }
    await authOps.deleteLoginUser(u.uid);
    deleted++;
  }
  return { deleted, kept, nextPageToken: page.pageToken ?? null };
}

const lastActivityMs = (u: UserRecord) =>
  Math.max(
    Date.parse(u.metadata.lastSignInTime ?? "") || 0,
    Date.parse(u.metadata.lastRefreshTime ?? "") || 0,
    Date.parse(u.metadata.creationTime ?? "") || 0,
  );

/**
 * Drafts belong to the claimant module (functions/src/claimant/drafts.ts, DraftDoc): every kind ("new", "revision",
 * "cancel") lives in drafts/{draftId} with the anonymous owner in `uid`. A draft is open while status == "open" and
 * expiresAt is in the future ("submitted" and "void" drafts are finished). Upload slots live under the draft.
 */
export async function hasOpenDraft(uid: string, nowMs: number = Date.now()): Promise<boolean> {
  const snap = await db.collection("drafts").where("uid", "==", uid).where("status", "==", "open").get();
  return snap.docs.some((d) => {
    const exp = (d.data() as Partial<DraftDoc>).expiresAt;
    return !exp || exp.toMillis() > nowMs;
  });
}

const scheduleOpts = { region: REGION, timeZone: TIME_ZONE, timeoutSeconds: 60 };

// 1.20 (7.5, 7.5.1 E): both steps now run inside cleanupJobs (jobs/cleanupRun.ts) with per-step progress records.
// TODO(1.20 F step 3): delete these two schedules in the follow-up deploy (jobs/transition.ts). Until then they are
// deliberate no-ops so the same cleanup never runs under two schedulers.
export const cleanupAuthAccounts = onSchedule({ ...scheduleOpts, schedule: "every day 03:30" }, async () => {
  logger.info("cleanupAuthAccounts: no-op, runs as a cleanupJobs step since 1.20");
});

export const cleanupAnonymousUsers = onSchedule({ ...scheduleOpts, schedule: "every day 04:00" }, async () => {
  logger.info("cleanupAnonymousUsers: no-op, runs as a cleanupJobs step since 1.20");
});
