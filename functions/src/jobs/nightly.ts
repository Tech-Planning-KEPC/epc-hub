// nightlySweep (design.md 7.5, 7.5.1 C/D): 매일 00:05 PT. Finds "due and not processed yet" work that the immediate
// paths and Cloud Tasks missed (enqueue failed, function cut off, task lost).
//  - redirect part: unfinished moves/returns, expired delegations (released with return; their notice mails wait
//    until 08:00 PT), redirects whose target can no longer process
//  - mail part: unexpanded events, re-evaluable no_recipient events, due queued/retry/unknown jobs, expired-lease
//    sending jobs, every intent whose runAt has passed
//  - the 6-hour mail waiting check
//  - 로그인 기기 기억 (9.10.2 F): device expiry, rememberUntil cleanup, old device / end request deletion, and the
//    liveRelease drift check
// Recorded in jobRuns/nightlySweep-{start} (runner); dailyJobs at 08:00 alerts when it did not finish.
import { expireRedirects, releaseUnavailableRedirects, resumeStalledRedirectMoves } from "../claims/redirect";
import { runMailSweep } from "../mail/worker";
import { enqueueSignatureOutageReminder } from "../signatures/mode";
import { mailWaitingCheck } from "./alerts";
import { checkLiveRelease, runRememberSweep } from "../accounts/rememberSweep";
import { PartialFailure, type JobCtx, type Task } from "./runner";

export async function redirectOpsSweep(ctx: JobCtx) {
  const r = await resumeStalledRedirectMoves(ctx.nowMs);
  return { moves: r.resumed.length, returns: r.resumedReturns.length };
}

/** 끝나는 날 (now >= endsAt) and target-unavailable releases (9.14.1, 9.14.10 F); moved here from dailyJobs (7.5). */
export async function redirectExpiry(ctx: JobCtx) {
  const exp = await expireRedirects(ctx.nowMs);
  const un = await releaseUnavailableRedirects();
  const out = { expired: exp.expired.length, targetUnavailable: un.released.length, failed: exp.failed + un.failed };
  if (out.failed) throw new PartialFailure(`${out.failed} redirect release(s) failed`, out);
  return out;
}

export async function mailSweep(ctx: JobCtx) {
  return runMailSweep(ctx.nowMs);
}

/** 9.10.2 F: remembered-device expiry, key cleanup, deletion of old device docs and end requests. */
export async function rememberDeviceSweep(ctx: JobCtx) {
  const r = await runRememberSweep(ctx.nowMs);
  if (r.failed) throw new PartialFailure(`${r.failed} remembered-device item(s) failed`, r);
  return r;
}

/** 9.10.2 F 늦은 배포의 확인 ③: serving revisions / rules release vs settings/liveRelease (alerts on drift). */
export async function liveReleaseCheck(ctx: JobCtx) {
  return checkLiveRelease(ctx.nowMs);
}

export const NIGHTLY_TASKS: Task[] = [
  { name: "redirectOps", run: redirectOpsSweep },
  // Before the mail part: the release mails (notBefore 08:00) and return approval mails get their jobs tonight.
  { name: "redirectExpiry", run: redirectExpiry },
  { name: "signatureOutageReminder", run: enqueueSignatureOutageReminder },
  { name: "mail", run: mailSweep },
  { name: "mailWaiting", run: mailWaitingCheck },
  { name: "rememberDevice", run: rememberDeviceSweep },
  { name: "liveRelease", run: liveReleaseCheck },
];
