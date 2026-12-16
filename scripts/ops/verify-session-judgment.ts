// scripts/verify-session-judgment: dev-only check that rules AND server enforce the session judgment (C) the same
// way, then the dev record verifiedReleases/{commit} (design 9.10.2 F 1·2).
//
//   scripts/verify-session-judgment --project <dev id> --accounts <file.json> [--commit <40-hex>] [--api-key <key>]
//        [--no-record]
//
// --accounts: a JSON file OUTSIDE the repository with dev test accounts (never commit it):
//   [{ "label": "dept-test", "uid": "<authUid>", "accountId": "<users doc id>", "accountType": "staff", "password": "..." },
//    { "label": "admin-test", "uid": "...", "accountId": "...", "accountType": "admin", "password": "..." }]
// The admin vectors need ADMIN_TOTP=off in the dev project (otherwise they are reported as skipped).
// Refused for any project not on DEV_PROJECT_IDS. The checkout must be clean and built (npm run build -w functions).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDevProject, REGION, assertProjectId } from "./lib/config.ts";
import { deployList, loadJudgmentConstants } from "./lib/entrypoints.ts";
import type { RestFirestore } from "./lib/firestore.ts";
import { realGcp } from "./lib/gcp.ts";
import { authTimeOf, parseAccountsFile, type Probes, type VectorFields } from "./lib/judgmentVectors.ts";
import { assertCommitId, dirtyFiles, fileAtCommit, headCommit, parseArgs, ROOT, str } from "./lib/repo.ts";
import { verifySessionJudgment } from "./lib/sessionJudgment.ts";
import { localTreeSha256 } from "./lib/treeHash.ts";

const DENY_CODES = new Set(["session_expired", "remember_expired", "session_released", "login_not_active"]);

async function webApiKey(project: string, given?: string): Promise<string> {
  if (given) return given;
  const r = await fetch(`https://${project}.web.app/__/firebase/init.json`);
  const j: any = await r.json().catch(() => ({}));
  if (!j.apiKey) throw new Error("cannot read the web API key from Hosting; pass --api-key");
  return j.apiKey;
}

function realProbes(project: string, apiKey: string, fs: RestFirestore): Probes {
  const docBase = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;
  return {
    now: () => Date.now(),
    async signIn(a) {
      const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: a.loginEmail ?? `${a.uid}@accounts.invalid`, password: a.password, returnSecureToken: true }),
      });
      const j: any = await r.json();
      if (j.mfaPendingCredential) return { skipped: `${a.label}: second factor required (ADMIN_TOTP not off)` };
      if (!r.ok || !j.idToken) throw new Error(`${a.label}: sign-in failed (${j.error?.message ?? r.status})`);
      return { idToken: j.idToken, authTime: authTimeOf(j.idToken) };
    },
    async snapshot(uid) {
      const d = (await fs.get(`authAccounts/${uid}`)) ?? {};
      const out: VectorFields = {};
      if (d.rememberUntil && typeof d.rememberUntil === "object") out.rememberUntil = d.rememberUntil;
      if (d.sessionsEndedAt instanceof Date) out.sessionsEndedAt = d.sessionsEndedAt;
      return out;
    },
    async apply(uid, f) {
      await fs.runTransaction(async (tx) => {
        const data: Record<string, any> = {};
        const del: string[] = [];
        if (f.rememberUntil) data.rememberUntil = f.rememberUntil;
        else del.push("rememberUntil");
        if (f.sessionsEndedAt) data.sessionsEndedAt = f.sessionsEndedAt;
        else del.push("sessionsEndedAt");
        tx.update(`authAccounts/${uid}`, data, { deleteFields: del });
      });
    },
    async probeRules(idToken, a) {
      const r = await fetch(`${docBase}/users/${encodeURIComponent(a.accountId)}`, { headers: { Authorization: `Bearer ${idToken}` } });
      await r.text();
      if (r.status === 200) return "allow";
      if (r.status === 403) return "deny";
      throw new Error(`rules probe: unexpected HTTP ${r.status}`);
    },
    async probeServer(idToken) {
      const r = await fetch(`https://${REGION}-${project}.cloudfunctions.net/getMyAccount`, {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: {} }),
      });
      const j: any = await r.json().catch(() => ({}));
      if (r.ok && j.result && !DENY_CODES.has(j.result.reason)) return { verdict: "allow" };
      const code = j.error?.details?.reason ?? j.result?.reason ?? j.error?.message;
      if (!r.ok && !j.error) throw new Error(`server probe: unexpected HTTP ${r.status}`);
      return { verdict: "deny", code };
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = str(args.project) ?? "";
  assertProjectId(project);
  if (!isDevProject(ROOT, project)) throw new Error(`refused: ${project} is not a listed dev project`);
  const accountsFile = str(args.accounts);
  if (!accountsFile) throw new Error("--accounts <file.json> is required");
  const accounts = parseAccountsFile(JSON.parse(readFileSync(accountsFile, "utf8")));
  const commit = str(args.commit) ?? headCommit();
  assertCommitId(commit);
  if (commit === headCommit()) {
    const dirty = dirtyFiles();
    if (dirty.length) throw new Error(`clean checkout required; changed: ${dirty.join(", ")}`);
  }
  const prodSrc = fileAtCommit(commit, "firestore.rules");
  const consts = loadJudgmentConstants(resolve(ROOT, "functions"), project);
  const list = deployList(consts);
  const localTree = commit === headCommit() ? await localTreeSha256(ROOT) : null;

  const gcp = realGcp(ROOT, project);
  const fs = gcp.firestore(project) as RestFirestore;
  const probes = realProbes(project, await webApiKey(project, str(args["api-key"])), fs);
  const r = await verifySessionJudgment({
    gcp,
    devProject: project,
    isDev: (p) => isDevProject(ROOT, p),
    region: REGION,
    commit,
    prodSrc,
    staff: consts.staff,
    all: list.names,
    version: consts.version,
    localTree,
    probes,
    accounts,
    write: args["no-record"] !== true,
    log: (s) => process.stdout.write(`[verify-session-judgment] ${s}\n`),
  });
  for (const v of r.vectors) process.stdout.write(`  ${v.ok ? "ok  " : "FAIL"} ${v.id}  rules=${v.rules ?? "-"} server=${v.server ?? "-"}${v.code ? ` (${v.code})` : ""}${v.note ? `  ${v.note}` : ""}\n`);
  for (const p of r.problems) process.stdout.write(`  - ${p}\n`);
  process.stdout.write(r.ok ? `PASS${r.written ? `: wrote ${project} verifiedReleases/${commit}` : " (not recorded: --no-record)"}\n` : "FAIL: nothing recorded\n");
  return r.ok ? 0 : 1;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    process.stderr.write(`ERROR: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
