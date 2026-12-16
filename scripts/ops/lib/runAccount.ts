// Per-run deploy service account deploy-<16> and its time-bounded grants (design 9.10.2 F "배포 권한의 기한과 실행별 주체").
import type { Gcp, ServiceAccount } from "./gcp.ts";
import { HttpError } from "./gcp.ts";
import { applyRunGrant, memberIsAccount, removeMembers, RUN_SA_PATTERN, runAccountOfMember, saMember, type Policy } from "./iamPolicy.ts";
import { LostOwnership, type OpsSession } from "./lockStore.ts";
import { runServiceAccountId } from "./iamPolicy.ts";

import type { Clock } from "./time.ts";

export const runEmail = (project: string, owner: string) => `${runServiceAccountId(owner)}@${project}.iam.gserviceaccount.com`;

type PolicyMutation = (p: Policy) => Policy | null | Promise<Policy | null>;

/** Read-modify-write of an IAM policy; `mutate` runs right before EVERY setIamPolicy attempt (guards go there). */
async function updatePolicy(get: () => Promise<Policy>, set: (p: Policy) => Promise<Policy>, mutate: PolicyMutation): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const cur = await get();
    const next = await mutate(cur);
    if (!next) return false;
    try {
      await set(next);
      return true;
    } catch (e) {
      if (e instanceof HttpError && (e.status === 409 || e.status === 412) && attempt < 5) continue; // etag conflict
      throw e;
    }
  }
}

export const updateProjectPolicy = (gcp: Gcp, project: string, mutate: PolicyMutation) =>
  updatePolicy(() => gcp.getProjectPolicy(project), (p) => gcp.setProjectPolicy(project, p), mutate);

export const updateSaPolicy = (gcp: Gcp, project: string, email: string, mutate: PolicyMutation) =>
  updatePolicy(() => gcp.getServiceAccountPolicy(project, email), (p) => gcp.setServiceAccountPolicy(project, email, p), mutate);

/**
 * Create this run's account. An existing account with the same email is never reused (owner collision: stop). Created
 * only while this run holds the lock (fenced right before): once the run's account was deleted by a newer owner's
 * cleanup, a run that lost the lock never recreates it.
 */
export async function createRunAccount(gcp: Gcp, project: string, session: OpsSession): Promise<ServiceAccount> {
  await session.fence(); // throws LostOwnership (writing nothing) when the lock moved on
  const owner = session.owner;
  const id = runServiceAccountId(owner);
  const email = `${id}@${project}.iam.gserviceaccount.com`;
  if (await gcp.getServiceAccount(project, email)) throw new Error(`${email} already exists; refusing to reuse it`);
  const sa = await gcp.createServiceAccount(project, id, `ops deploy run ${id.slice(7)}`);
  if (!/^\d+$/.test(sa.uniqueId)) throw new Error("created account has no numeric uniqueId");
  return sa;
}

export interface GrantSpec {
  project: string;
  sa: ServiceAccount;
  roles: string[];
  actAs: string[];
  operatorEmail: string;
  expiryMs: number;
  label: string;
  /** Throws when the binding may no longer be written (under 2 minutes left); called before every setIamPolicy. */
  guard?: () => void;
}

/**
 * Write the per-role conditional bindings for this fence: project roles, serviceAccountUser on each act-as account,
 * and tokenCreator for the operator on the run account (needed for generateAccessToken / ADC impersonation). Every
 * binding carries the same expiry; earlier bindings of the run account are replaced.
 */
export async function grantRun(gcp: Gcp, g: GrantSpec): Promise<void> {
  const member = saMember(g.sa.email);
  const guarded = (f: (p: Policy) => Policy | null) => (p: Policy) => {
    g.guard?.();
    return f(p);
  };
  await updateProjectPolicy(gcp, g.project, guarded((p) => applyRunGrant(p, member, g.roles, g.expiryMs, g.label)));
  for (const target of g.actAs) {
    await updateSaPolicy(gcp, g.project, target, guarded((p) => applyRunGrant(p, member, ["roles/iam.serviceAccountUser"], g.expiryMs, g.label)));
  }
  await updateSaPolicy(gcp, g.project, g.sa.email, guarded((p) => applyRunGrant(p, `user:${g.operatorEmail}`, ["roles/iam.serviceAccountTokenCreator"], g.expiryMs, g.label)));
}

/** Remove every binding of an account (live or deleted form) from the project and act-as policies. */
export async function removeAccountBindings(gcp: Gcp, project: string, email: string, actAs: string[]): Promise<string[]> {
  const removed: string[] = [];
  const strip = (p: Policy) => {
    const r = removeMembers(p, (m) => memberIsAccount(m, email));
    removed.push(...r.removed);
    return r.removed.length ? r.policy : null;
  };
  await updateProjectPolicy(gcp, project, strip);
  for (const t of actAs) await updateSaPolicy(gcp, project, t, strip).catch((e) => (e instanceof HttpError && e.status === 404 ? false : Promise.reject(e)));
  return removed;
}

/** Normal end / settling ①: delete our own account by uniqueId, then its bindings. */
export async function revokeOwnRun(gcp: Gcp, project: string, sa: ServiceAccount, actAs: string[]): Promise<void> {
  await gcp.deleteServiceAccount(project, sa.uniqueId);
  await removeAccountBindings(gcp, project, sa.email, actAs);
}

/**
 * Guard before every destructive call on OTHER runs' accounts or bindings: re-read opsLock and require that this run
 * still holds it. A woken-up old run fails here (the lock names the new owner) and stops with LostOwnership, so it
 * can neither delete the new owner's account nor strip its bindings.
 */
export async function assertStillHeld(session: OpsSession, what: string): Promise<void> {
  const lock = await session.readLock();
  if (!lock || lock.owner !== session.owner || lock.state !== "held") {
    throw new LostOwnership(`ops lock not held by this run (owner ${lock?.owner || "(none)"}, state ${lock?.state ?? "(none)"}); not ${what}`);
  }
}

/**
 * Before granting anything: delete other runs' deploy-* accounts and their bindings. Each deletion AND each
 * setIamPolicy that strips other runs' members re-reads opsLock.owner right before (assertStillHeld) and skips the
 * account of the current owner (a woken-up old run cannot delete or strip ours, because it no longer passes this check).
 */
export async function cleanupOtherRuns(gcp: Gcp, project: string, session: OpsSession, actAs: string[], log: (s: string) => void): Promise<string[]> {
  const mine = runEmail(project, session.owner);
  const deleted: string[] = [];
  const accounts = (await gcp.listServiceAccounts(project)).filter((a) => RUN_SA_PATTERN.test(a.email.split("@")[0]) && a.email.endsWith(`@${project}.iam.gserviceaccount.com`));
  for (const a of accounts) {
    if (a.email === mine) continue;
    await assertStillHeld(session, "deleting other run accounts");
    await gcp.deleteServiceAccount(project, a.uniqueId);
    deleted.push(a.email);
    log(`deleted old run account ${a.email}`);
  }
  // Bindings of deleted/unknown run accounts (including "deleted:serviceAccount:..." members).
  const stale = (m: string) => {
    const e = runAccountOfMember(m, project);
    return !!e && e !== mine;
  };
  const strip = async (p: Policy) => {
    const r = removeMembers(p, stale);
    if (!r.removed.length) return null;
    await assertStillHeld(session, "removing other run bindings"); // right before this setIamPolicy
    return r.policy;
  };
  await updateProjectPolicy(gcp, project, strip);
  for (const t of actAs) await updateSaPolicy(gcp, project, t, strip).catch((e) => (e instanceof HttpError && e.status === 404 ? false : Promise.reject(e)));
  return deleted;
}

/** Wait until the run account really has `permissions` (testIamPermissions as that account). */
export async function waitForPermissions(gcp: Gcp, project: string, sa: ServiceAccount, permissions: string[], clock: Clock, timeoutMs: number): Promise<void> {
  const until = clock.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      const tok = await gcp.generateAccessToken(sa.uniqueId, 300);
      const have = await gcp.testProjectPermissions(project, permissions, tok.token);
      const missing = permissions.filter((p) => !have.includes(p));
      if (!missing.length) return;
      last = `missing ${missing.join(", ")}`;
    } catch (e) {
      last = (e as Error).message;
    }
    if (clock.now() >= until) throw new Error(`run account permissions did not propagate: ${last}`);
    await clock.sleep(10_000);
  }
}

/** Is our own account still there (by uniqueId)? A vanished account ends the run as verify_failed, unsettled. */
export async function runAccountAlive(gcp: Gcp, project: string, sa: ServiceAccount): Promise<boolean> {
  const a = await gcp.getServiceAccount(project, sa.uniqueId);
  return !!a && a.uniqueId === sa.uniqueId;
}
