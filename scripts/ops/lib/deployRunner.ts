// Locked deploy of Firestore rules and Functions (design 9.10.2 F). One target at a time; every target:
//   fence (>= 10 min lease, skew <= 30 s) -> grantExpiresAt written -> per-role IAM bindings for this run's account
//   (expiry = fence + 18 min) -> wait for permissions -> fresh fence (<= 60 s) -> the cloud call -> post-call fence ->
//   result from the real state (never from the CLI exit code / a lost response).
// After all targets the read-only live check runs (download mode) and, if it passes, settings/liveRelease is written
// in a fence; then the run account is deleted and the lock released. A failed check marks verify_failed and tries to
// settle. Lost ownership writes nothing.
import type { FirestoreClient } from "./firestore.ts";
import type { Gcp, ServiceAccount } from "./gcp.ts";
import { FUNCTION_TARGET_PERMISSIONS, FUNCTION_TARGET_ROLES, JUDGMENT_ENV, MIN_SESSION_JUDGMENT_VERSION, RULES_TARGET_PERMISSIONS, RULES_TARGET_ROLES } from "./config.ts";
import { decodeLiveRelease, functionTreeHash, liveCheck, observeServing, type VerifiedRelease } from "./liveCheck.ts";
import { FEATURES_PATH, LIVE_RELEASE_PATH, LockBusy, LostOwnership, OpsSession, randomOwner } from "./lockStore.ts";
import {
  checkJudgmentEnv,
  checkTraffic,
  compareWithLiveRelease,
  createdAtOrAfter,
  functionResource,
  matchDeployOperations,
  shortName,
  type Check,
} from "./operations.ts";
import { recoverToHeld, settleFailure, type ExternalCtx } from "./recovery.ts";
import { sha256Text } from "./rulesSource.ts";
import { cleanupOtherRuns, createRunAccount, grantRun, revokeOwnRun, runAccountAlive, waitForPermissions } from "./runAccount.ts";
import type { CliRun } from "./cliRunner.ts";
import { FENCE_MIN_REMAINING_MS, grantWritable, MAX_CLOCK_SKEW_MS, MINUTE, plannedGrantExpiry, RULES_TOKEN_LIFETIME_S, rulesTokenUsable, type Clock } from "./time.ts";

export interface FunctionDeployer {
  deployFunction(project: string, fn: string, timeoutMs: number, log: (s: string) => void): Promise<CliRun>;
  dispose(): void;
}

export interface DeployDeps {
  gcp: Gcp;
  fs: FirestoreClient;
  clock: Clock;
  log: (s: string) => void;
  makeCli: (sa: ServiceAccount) => FunctionDeployer;
  owner?: string;
  recoveryMaxWaitMs?: number;
  permissionWaitMs?: number;
  operationWaitMs?: number;
}

export interface DeployPlan {
  project: string;
  region: string;
  commit: string;
  /** Exact rules source to deploy, or null when rules are not a target. */
  rulesSource: string | null;
  /** Function targets, deployed one by one. */
  functions: string[];
  /** Every deployed function: checked after the deploy and recorded in liveRelease. */
  liveFunctions: string[];
  staff: string[];
  /** prod: the dev verifiedReleases/{commit}; dev --locked: built from the local tree and the deployed rules. */
  record: VerifiedRelease;
  version: number;
  actAs: string[];
  operatorEmail: string;
  isProd: boolean;
  repairLiveMismatch: boolean;
}

export type DeployOutcome =
  | { kind: "ok"; owner: string }
  | { kind: "busy"; reason: string }
  | { kind: "refused"; reason: string; owner: string }
  | { kind: "lost"; reason: string; owner: string }
  | { kind: "verify_failed"; reason: string; settled: boolean; owner: string }
  | { kind: "recovery_pending"; reason: string; owner: string };

class TargetFailed extends Error {}
class AccountVanished extends Error {}

export async function runLockedDeploy(d: DeployDeps, plan: DeployPlan): Promise<DeployOutcome> {
  const owner = d.owner ?? randomOwner();
  const session = new OpsSession({ fs: d.fs, clock: d.clock, owner, command: "deploy", log: d.log });
  const ext: ExternalCtx = { gcp: d.gcp, clock: d.clock, project: plan.project, region: plan.region, functions: plan.liveFunctions, log: d.log };
  let lostReason = "";
  const onLost = (e: Error) => {
    lostReason = e.message;
    d.log(`WARN: ops lock renewal failed: ${e.message}`);
  };

  try {
    const got = await session.acquire();
    session.startAutoRenew(onLost);
    d.log(`ops lock owner ${owner}`);
    if (got.state === "recovering") {
      try {
        await recoverToHeld(session, ext, d.recoveryMaxWaitMs ?? 3 * 60 * MINUTE);
      } catch (e) {
        session.stopAutoRenew();
        if (e instanceof LostOwnership) return { kind: "lost", reason: e.message, owner };
        return { kind: "recovery_pending", reason: (e as Error).message, owner };
      }
    }
  } catch (e) {
    session.stopAutoRenew();
    if (e instanceof LockBusy) return { kind: "busy", reason: e.message };
    throw e;
  }

  // ---- held from here ----
  let sa: ServiceAccount | null = null;
  let cli: FunctionDeployer | null = null;
  let cloudTouched = false;
  let accountVanished = false;
  try {
    // Start-time comparison with settings/liveRelease (prod).
    let knownGood: Record<string, string> | undefined;
    if (plan.isProd) {
      const lr = decodeLiveRelease(await d.fs.get(LIVE_RELEASE_PATH));
      if (!lr) {
        const features = (await d.fs.get(FEATURES_PATH)) ?? {};
        if (features.rememberDeviceOpenedAt) {
          await session.release();
          return { kind: "refused", reason: "settings/liveRelease is missing although the feature was opened (rememberDeviceOpenedAt); not bootstrapping", owner };
        }
        d.log("liveRelease missing and the feature never opened: first production deploy, the post-deploy check writes it");
      } else {
        const now = await observeServing(d.gcp, plan.project, plan.region, [...new Set([...plan.liveFunctions, ...Object.keys(lr.revisions)])]);
        const diffs = compareWithLiveRelease(lr, now);
        if (diffs.length && !plan.repairLiveMismatch) {
          await session.release();
          return { kind: "refused", reason: `serving state differs from settings/liveRelease (rerun with --repair-live-mismatch to redeploy):\n  ${diffs.join("\n  ")}`, owner };
        }
        if (diffs.length) d.log(`WARN: liveRelease mismatch, redeploying to repair:\n  ${diffs.join("\n  ")}`);
        if (lr.commit === plan.commit && lr.sourceTreeSha256 === plan.record.sourceTreeSha256) knownGood = lr.revisions;
      }
    }

    await cleanupOtherRuns(d.gcp, plan.project, session, plan.actAs, d.log);
    sa = await createRunAccount(d.gcp, plan.project, owner);
    d.log(`run account ${sa.email} (uniqueId ${sa.uniqueId})`);

    const grantForTarget = async (roles: string[], perms: string[], label: string): Promise<{ fence: number; expiry: number }> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!(await runAccountAlive(d.gcp, plan.project, sa!))) throw new AccountVanished(`run account ${sa!.email} vanished`);
        const t = await session.fence(FENCE_MIN_REMAINING_MS);
        const expiry = plannedGrantExpiry(t);
        const lock = await session.writeGrant(expiry); // before setIamPolicy
        // Checked before EVERY setIamPolicy: a binding that would end within 2 minutes is never written. The local
        // clock is pushed forward by the allowed skew so a slow machine cannot write a nearly expired binding.
        const guard = () => {
          const w = grantWritable(expiry, d.clock.now() + MAX_CLOCK_SKEW_MS, lock.leaseUntil);
          if (!w.ok) throw new Error(`grant not writable: ${w.reason}`);
        };
        guard();
        cloudTouched = true;
        await grantRun(d.gcp, { project: plan.project, sa: sa!, roles, actAs: roles === FUNCTION_TARGET_ROLES ? plan.actAs : [], operatorEmail: plan.operatorEmail, expiryMs: expiry, label: `${owner.slice(0, 8)}-${label}`, guard });
        await waitForPermissions(d.gcp, plan.project, sa!, perms, d.clock, Math.min(d.permissionWaitMs ?? 5 * MINUTE, expiry - d.clock.now() - 10 * MINUTE));
        if (expiry - d.clock.now() >= 10 * MINUTE) return { fence: t, expiry };
        d.log(`grant for ${label} has under 10 minutes left after propagation; granting again`);
      }
      throw new Error(`could not obtain a usable grant for ${label}`);
    };

    // ---- rules ----
    if (plan.rulesSource != null) {
      const expected = sha256Text(plan.rulesSource);
      await grantForTarget(RULES_TARGET_ROLES, RULES_TARGET_PERMISSIONS, "rules");
      const f = await session.fence(FENCE_MIN_REMAINING_MS);
      const tok = await d.gcp.generateAccessToken(sa.uniqueId, RULES_TOKEN_LIFETIME_S);
      if (!rulesTokenUsable(tok.expireTime, f)) throw new TargetFailed(`rules token expires ${new Date(tok.expireTime).toISOString()}, after fence + 18 min`);
      const ruleset = await d.gcp.createRuleset(plan.project, plan.rulesSource, tok.token);
      // Fence again (>= 10 min left) when more than 60 s passed since the last one; the token bound stays fence + 18 min.
      await session.freshFence(FENCE_MIN_REMAINING_MS);
      let outcome: Check;
      try {
        const rel = await d.gcp.patchRelease(plan.project, ruleset, tok.token);
        outcome = shortName(rel.rulesetName) === shortName(ruleset) ? { ok: true } : { ok: false, reason: `release points at ${rel.rulesetName}` };
      } catch (e) {
        d.log(`rules releases.patch response lost (${(e as Error).message}); deciding from releases.get`);
        await session.fence();
        const cur = await d.gcp.getRelease(plan.project);
        const sha = sha256Text(await d.gcp.getRulesetSource(cur.rulesetName));
        outcome = sha === expected ? { ok: true } : { ok: false, reason: `active rules hash ${sha} != expected ${expected}` };
      }
      await session.fence(); // post-call fence
      if (!outcome.ok) throw new TargetFailed(`rules: ${outcome.reason}`);
      d.log(`rules released (${shortName(ruleset)})`);
    }

    // ---- functions, one by one ----
    if (plan.functions.length) cli = d.makeCli(sa);
    for (const fn of plan.functions) {
      const { expiry } = await grantForTarget(FUNCTION_TARGET_ROLES, FUNCTION_TARGET_PERMISSIONS, `fn-${fn}`.slice(0, 40));
      const start = await session.freshFence(FENCE_MIN_REMAINING_MS);
      if (!(await runAccountAlive(d.gcp, plan.project, sa))) throw new AccountVanished(`run account ${sa.email} vanished`);
      d.log(`deploying function ${fn}`);
      const run = await cli!.deployFunction(plan.project, fn, expiry - d.clock.now(), d.log);
      await session.fence(); // post-call fence: stops here (writing nothing) if ownership was lost
      if (run.code !== 0) d.log(`CLI for ${fn} exited ${run.code}${run.timedOut ? " (killed by timer)" : ""}; result is decided from the real state`);
      const target = functionResource(plan.project, plan.region, fn);
      const ops = matchDeployOperations(await d.gcp.listFunctionOperations(plan.project, plan.region), target, start);
      for (const op of ops) await session.recordOperation(op.name);
      const until = d.clock.now() + (d.operationWaitMs ?? 40 * MINUTE);
      for (const op of ops) {
        let cur = op;
        while (!cur.done) {
          if (d.clock.now() > until) throw new TargetFailed(`${fn}: operation ${shortName(op.name)} still running`);
          await d.clock.sleep(15_000);
          await session.freshFence(FENCE_MIN_REMAINING_MS); // keeps the lease and stops at once if ownership was lost
          cur = await d.gcp.getFunctionOperation(op.name);
        }
        if (cur.error) d.log(`${fn}: operation ${shortName(op.name)} ended with error ${cur.error.message ?? cur.error.code}`);
      }
      const r = await functionOutcome(d.gcp, plan, fn, start);
      if (!r.ok) throw new TargetFailed(`${fn}: ${r.reason}`);
      d.log(`function ${fn} ok (${r.revision})`);
    }

    // ---- post-deploy verification and liveRelease ----
    await session.fence();
    const live = await liveCheck({
      gcp: d.gcp,
      project: plan.project,
      region: plan.region,
      commit: plan.commit,
      record: plan.record,
      staff: plan.staff,
      others: plan.liveFunctions,
      floor: MIN_SESSION_JUDGMENT_VERSION,
      exactVersion: plan.version,
      mode: "download",
      knownGood,
      log: d.log,
    });
    if (!live.ok) throw new TargetFailed(`post-deploy verification failed:\n  ${live.problems.join("\n  ")}`);
    await session.writeLiveRelease({
      commit: plan.commit,
      sourceTreeSha256: plan.record.sourceTreeSha256,
      revisions: live.observed.revisions,
      rulesRelease: live.observed.rulesRelease,
    });
    d.log("settings/liveRelease written");
    cli?.dispose();
    cli = null;
    await revokeOwnRun(d.gcp, plan.project, sa, plan.actAs);
    await session.release();
    return { kind: "ok", owner };
  } catch (e) {
    cli?.dispose();
    session.stopAutoRenew();
    const msg = (e as Error).message;
    if (e instanceof LostOwnership || session.lost) {
      d.log(`WARN: ops lock lost (${lostReason || msg}); stopping without writing anything`);
      return { kind: "lost", reason: lostReason || msg, owner };
    }
    if (e instanceof AccountVanished) accountVanished = true;
    if (!cloudTouched) {
      // Nothing was granted: undo the account (if any) and release normally.
      try {
        if (sa) await revokeOwnRun(d.gcp, plan.project, sa, plan.actAs);
        await session.release();
      } catch (e2) {
        d.log(`WARN: cleanup after an early failure did not finish: ${(e2 as Error).message}`);
      }
      return { kind: "refused", reason: msg, owner };
    }
    try {
      await session.markVerifyFailed(msg.slice(0, 1500));
    } catch (e2) {
      d.log(`WARN: could not mark verify_failed (${(e2 as Error).message}); stopping without writing anything`);
      return { kind: "lost", reason: (e2 as Error).message, owner };
    }
    d.log(`WARN: verify_failed: ${msg}`);
    const ok = await settleFailure(session, ext, sa, plan.actAs, accountVanished);
    return { kind: "verify_failed", reason: msg, settled: ok, owner };
  }
}

/** Real state of one deployed function after its operation(s) ended. */
export async function functionOutcome(gcp: Gcp, plan: DeployPlan, fn: string, startMs: number): Promise<Check & { revision?: string }> {
  const f = await gcp.getFunction(plan.project, plan.region, fn);
  if (!f) return { ok: false, reason: "not found after deploy" };
  if (f.state !== "ACTIVE") return { ok: false, reason: `state ${f.state}` };
  const svcName = f.serviceConfig?.service;
  const rev = shortName(f.serviceConfig?.revision);
  if (!svcName || !rev) return { ok: false, reason: "no service/revision" };
  const revision = await gcp.getRevision(`${svcName}/revisions/${rev}`);
  if (!createdAtOrAfter(revision, startMs)) return { ok: false, reason: `revision ${rev} was not created by this deploy (created ${revision.createTime})` };
  const svc = await gcp.getService(svcName);
  const t = checkTraffic(svc, rev);
  if (!t.ok) return t;
  const env = checkJudgmentEnv(revision, JUDGMENT_ENV, MIN_SESSION_JUDGMENT_VERSION, plan.version);
  if (!env.ok) return env;
  const tree = await functionTreeHash(gcp, f);
  if (tree !== plan.record.sourceTreeSha256) return { ok: false, reason: `source tree ${tree} != verified ${plan.record.sourceTreeSha256}` };
  return { ok: true, revision: rev };
}
