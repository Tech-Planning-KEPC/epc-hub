// Dev-only admin MFA switch migration (design 9.10.1 B, Q47). Run by scripts/dev-admin-mfa-off.ts, never by a
// callable. "off": remove every second factor from each active admin login and mark it mfa:"off" (only the dev
// rules accept that). "revert": check the deployed Firestore rules no longer carry the dev exception, then clear
// mfa so admins go back to TOTP (re-enrol through operator recovery). Re-runnable; the end state is re-read and
// reported. Refused outside a listed dev project.
import { GoogleAuth } from "google-auth-library";
import { auth, db, FieldValue } from "../lib/firebase";
import { currentProjectId, isDevProject } from "../lib/env";
import { writeAudit } from "../lib/audit";

/** Marker the dev rules replace (scripts/deploy.sh); the canonical rules keep only this comment. */
export const DEV_RULES_MARKER = "/*DEV_ADMIN_MFA_OFF*/";
/** Text the dev rules put in place of the marker. */
export const DEV_RULES_EXCEPTION = "|| acct().get('mfa', '') == 'off'";

export interface DevMfaReport {
  project: string;
  mode: "off" | "revert";
  admins: { uid: string; accountId: string; factorsBefore: number; factorsAfter: number; mfa: string | null }[];
}

async function deployedFirestoreRules(project: string): Promise<string> {
  const client = await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
  const base = "https://firebaserules.googleapis.com/v1";
  const rel = await client.request<{ rulesetName: string }>({ url: `${base}/projects/${project}/releases/cloud.firestore` });
  const rs = await client.request<{ source: { files: { content: string }[] } }>({ url: `${base}/${rel.data.rulesetName}` });
  return rs.data.source.files.map((f) => f.content).join("\n");
}

export async function devAdminMfa(opts: { mode: "off" | "revert"; operator: string; skipRulesCheck?: boolean }): Promise<DevMfaReport> {
  const project = currentProjectId();
  if (!isDevProject(project)) throw new Error(`refused: ${project || "(no project)"} is not a listed dev project`);
  if (opts.mode === "revert" && !opts.skipRulesCheck) {
    const src = await deployedFirestoreRules(project);
    if (src.includes(DEV_RULES_EXCEPTION)) {
      throw new Error("refused: the deployed Firestore rules still accept mfa:'off'. Remove ADMIN_TOTP=off and run scripts/deploy.sh dev first.");
    }
  }
  const snap = await db.collection("authAccounts").where("accountType", "==", "admin").where("status", "==", "active").get();
  const report: DevMfaReport = { project, mode: opts.mode, admins: [] };
  for (const d of snap.docs) {
    const uid = d.id;
    const accountId = String(d.get("accountId"));
    const before = (await auth.getUser(uid)).multiFactor?.enrolledFactors?.length ?? 0;
    if (opts.mode === "off") {
      if (before > 0) await auth.updateUser(uid, { multiFactor: { enrolledFactors: null } });
      if (d.get("mfa") !== "off") await d.ref.update({ mfa: "off" });
    } else if (d.get("mfa") !== undefined) {
      await d.ref.update({ mfa: FieldValue.delete() });
    }
    const after = (await auth.getUser(uid)).multiFactor?.enrolledFactors?.length ?? 0;
    const mfa = ((await d.ref.get()).get("mfa") as string | undefined) ?? null;
    report.admins.push({ uid, accountId, factorsBefore: before, factorsAfter: after, mfa });
    await writeAudit(null, {
      action: opts.mode === "off" ? "admin.mfa_dev_off" : "admin.mfa_dev_revert",
      actor: "operator",
      target: `users/${accountId}`,
      details: { operator: opts.operator, factorsBefore: before, factorsAfter: after },
    });
  }
  return report;
}
