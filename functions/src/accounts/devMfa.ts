// Dev-only admin MFA switch migration (design 9.10.1 B, Q47; 22nd review I7). Run by scripts/dev-admin-mfa-off.ts,
// never by a callable. Refused outside a listed dev project.
//   "off"   : requires the DEPLOYED state to be the dev pair: Firestore rules == the repository firestore.rules with
//             the dev exception filled in, and the deployed functions env has ADMIN_TOTP=off. Then, per active admin
//             login: remove every second factor, mark mfa:"off", audit.
//   "revert": requires the DEPLOYED state to be the production pair: Firestore rules == the repository
//             firestore.rules (whitespace-normalized, exact otherwise) and no ADMIN_TOTP=off in the deployed
//             functions env. Then, per admin: clear mfa, audit. Admins re-enrol TOTP through operator recovery.
// Both modes record per-admin step state in ops/devAdminMfa, so an interrupted run continues where it stopped and a
// finished one changes nothing when run again (no duplicate audit entries). The end state is re-read and reported.
import { GoogleAuth } from "google-auth-library";
import { auth, db, FieldValue, Timestamp } from "../lib/firebase";
import { currentProjectId, isDevProject } from "../lib/env";
import { writeAudit } from "../lib/audit";
import { REGION } from "../shared/constants";

/** Marker the dev rules replace (scripts/deploy.sh); the canonical rules keep only this comment. */
export const DEV_RULES_MARKER = "/*DEV_ADMIN_MFA_OFF*/";
/** Text the dev rules put in place of the marker. */
export const DEV_RULES_EXCEPTION = "|| acct().get('mfa', '') == 'off'";
/** Deployed function whose env is read (every function of the codebase gets the same .env values). */
export const ENV_PROBE_FUNCTION = "createDraft";
export const progressRef = () => db.doc("ops/devAdminMfa");

export type DevMfaMode = "off" | "revert";

export interface DevMfaReport {
  project: string;
  mode: DevMfaMode;
  runId: string;
  resumed: boolean;
  admins: { uid: string; accountId: string; factorsBefore: number; factorsAfter: number; mfa: string | null }[];
}

/** What the deployed project looks like; injectable so the comparison is tested without a network. */
export interface DeployedState {
  /** Source files of the ruleset released to cloud.firestore. */
  firestoreRules(project: string): Promise<string[]>;
  /** serviceConfig.environmentVariables of one deployed function (Cloud Functions v2 getFunction). */
  functionEnv(project: string): Promise<Record<string, string>>;
}

// ---------- comparison (pure) ----------

/** Whitespace-normalized rules text: CRLF -> LF, every whitespace run -> one space, trimmed. Nothing else changes. */
export function normalizeRules(src: string): string {
  return src.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

/** The dev rule set scripts/deploy.sh builds from the canonical one (marker must appear exactly once). */
export function devRulesFrom(canonical: string): string {
  if (canonical.split(DEV_RULES_MARKER).length !== 2) throw new Error("firestore.rules must contain the dev marker exactly once");
  return canonical.replace(DEV_RULES_MARKER, DEV_RULES_EXCEPTION);
}

/** Problems with the deployed pair for this mode ([] = ready). `canonical` is the repository firestore.rules. */
export function deployedStateProblems(mode: DevMfaMode, canonical: string, deployedFiles: string[], env: Record<string, string>): string[] {
  const out: string[] = [];
  if (canonical.includes(DEV_RULES_EXCEPTION)) out.push("the repository firestore.rules contains the dev exception");
  const expected = mode === "revert" ? canonical : devRulesFrom(canonical);
  if (deployedFiles.length !== 1) out.push(`deployed Firestore ruleset has ${deployedFiles.length} files, expected 1`);
  else if (normalizeRules(deployedFiles[0]) !== normalizeRules(expected)) {
    out.push(
      mode === "revert"
        ? "deployed Firestore rules are not the repository firestore.rules (production set)"
        : "deployed Firestore rules are not the dev rule set built from the repository firestore.rules",
    );
  }
  const totp = (env.ADMIN_TOTP ?? "").trim();
  if (mode === "revert" && totp === "off") out.push("deployed functions still have ADMIN_TOTP=off");
  if (mode === "off" && totp !== "off") out.push("deployed functions do not have ADMIN_TOTP=off");
  return out;
}

// ---------- deployed state over the Google APIs ----------

export function googleDeployedState(region = REGION, fnName = ENV_PROBE_FUNCTION): DeployedState {
  const client = () => new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
  return {
    async firestoreRules(project) {
      const c = await client();
      const base = "https://firebaserules.googleapis.com/v1";
      const rel = await c.request<{ rulesetName: string }>({ url: `${base}/projects/${project}/releases/cloud.firestore` });
      const rs = await c.request<{ source: { files: { content: string }[] } }>({ url: `${base}/${rel.data.rulesetName}` });
      return rs.data.source.files.map((f) => f.content);
    },
    async functionEnv(project) {
      const c = await client();
      const url = `https://cloudfunctions.googleapis.com/v2/projects/${project}/locations/${region}/functions/${fnName}`;
      const r = await c.request<{ serviceConfig?: { environmentVariables?: Record<string, string> } }>({ url });
      if (!r.data.serviceConfig) throw new Error(`function ${fnName} has no serviceConfig`);
      return r.data.serviceConfig.environmentVariables ?? {};
    },
  };
}

// ---------- progress (ops/devAdminMfa) ----------

type Step = "factors_removed" | "marked" | "cleared" | "audited";
interface AdminProgress {
  accountId: string;
  steps: Step[];
  factorsBefore: number;
}
interface ProgressDoc {
  runId: string;
  mode: DevMfaMode;
  status: "running" | "done";
  operator: string;
  startedAt: Timestamp;
  finishedAt?: Timestamp;
  admins: Record<string, AdminProgress>;
}

async function startOrResume(mode: DevMfaMode, operator: string): Promise<{ doc: ProgressDoc; resumed: boolean }> {
  return db.runTransaction(async (tx) => {
    const cur = (await tx.get(progressRef())).data() as ProgressDoc | undefined;
    if (cur && cur.mode === mode && cur.status === "running") return { doc: cur, resumed: true };
    // A finished run of the same mode is re-checked as a new run (each admin step is idempotent; audits are per run).
    const doc: ProgressDoc = {
      runId: `${mode}_${Date.now().toString(36)}`,
      mode,
      status: "running",
      operator,
      startedAt: Timestamp.now(),
      admins: {},
    };
    tx.set(progressRef(), doc);
    return { doc, resumed: false };
  });
}

async function recordStep(uid: string, accountId: string, step: Step, factorsBefore: number): Promise<void> {
  await progressRef().set(
    { admins: { [uid]: { accountId, factorsBefore, steps: FieldValue.arrayUnion(step) } } } as any,
    { merge: true },
  );
}

// ---------- the migration ----------

export async function devAdminMfa(opts: {
  mode: DevMfaMode;
  operator: string;
  /** Contents of the repository firestore.rules (the production rule set). */
  canonicalRules: string;
  deployed?: DeployedState;
}): Promise<DevMfaReport> {
  const project = currentProjectId();
  if (!isDevProject(project)) throw new Error(`refused: ${project || "(no project)"} is not a listed dev project`);
  const deployed = opts.deployed ?? googleDeployedState();
  const [files, env] = await Promise.all([deployed.firestoreRules(project), deployed.functionEnv(project)]);
  const problems = deployedStateProblems(opts.mode, opts.canonicalRules, files, env);
  if (problems.length) {
    const fix =
      opts.mode === "revert"
        ? "Remove ADMIN_TOTP=off from functions/.env.<project> and run scripts/deploy.sh dev (rules AND functions) first."
        : "Set ADMIN_TOTP=off in functions/.env.<project> and run scripts/deploy.sh dev (rules AND functions) first.";
    throw new Error(`refused: ${problems.join("; ")}. ${fix}`);
  }

  const { doc: prog, resumed } = await startOrResume(opts.mode, opts.operator);
  const snap = await db.collection("authAccounts").where("accountType", "==", "admin").where("status", "==", "active").get();
  const report: DevMfaReport = { project, mode: opts.mode, runId: prog.runId, resumed, admins: [] };
  for (const d of snap.docs) {
    const uid = d.id;
    const accountId = String(d.get("accountId"));
    const done = new Set(prog.admins[uid]?.steps ?? []);
    const before = prog.admins[uid]?.factorsBefore ?? ((await auth.getUser(uid)).multiFactor?.enrolledFactors?.length ?? 0);
    if (opts.mode === "off") {
      // Re-done when Auth still shows factors, even if recorded (idempotent; a factor added meanwhile goes too).
      const now = (await auth.getUser(uid)).multiFactor?.enrolledFactors?.length ?? 0;
      if (now > 0) await auth.updateUser(uid, { multiFactor: { enrolledFactors: null } });
      if (!done.has("factors_removed")) await recordStep(uid, accountId, "factors_removed", before);
      if ((await d.ref.get()).get("mfa") !== "off") await d.ref.update({ mfa: "off" });
      if (!done.has("marked")) await recordStep(uid, accountId, "marked", before);
    } else {
      if ((await d.ref.get()).get("mfa") !== undefined) await d.ref.update({ mfa: FieldValue.delete() });
      if (!done.has("cleared")) await recordStep(uid, accountId, "cleared", before);
    }
    const after = (await auth.getUser(uid)).multiFactor?.enrolledFactors?.length ?? 0;
    const mfa = ((await d.ref.get()).get("mfa") as string | undefined) ?? null;
    if (!done.has("audited")) {
      await writeAudit(null, {
        action: opts.mode === "off" ? "admin.mfa_dev_off" : "admin.mfa_dev_revert",
        actor: "operator",
        target: `users/${accountId}`,
        details: { operator: opts.operator, runId: prog.runId, factorsBefore: before, factorsAfter: after },
      });
      await recordStep(uid, accountId, "audited", before);
    }
    report.admins.push({ uid, accountId, factorsBefore: before, factorsAfter: after, mfa });
  }
  const reached = report.admins.every((a) => (opts.mode === "revert" ? a.mfa === null : a.factorsAfter === 0 && a.mfa === "off"));
  if (reached) await progressRef().update({ status: "done", finishedAt: Timestamp.now() });
  return report;
}
