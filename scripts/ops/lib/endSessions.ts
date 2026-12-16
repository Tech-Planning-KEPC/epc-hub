// Core of scripts/end-remembered-sessions (design 9.10.2 F 되돌리기 하한: "모든 기억을 당장 끝내야 하면").
// For every active login (authAccounts) that still has a live remember key, run the SAME transaction as D3 `all`
// (end devices, sessionsEndedAt = commit time, sessionsChangedAt signal, audit log). No Auth token revocation.
//
// The per-UID transaction belongs to the functions code (owned by the 1.26 functions work). This module only selects
// UIDs and calls it through EndSessionsAdapter, so the database logic stays in one place.
//   DEPENDENCY (to wire after the functions side lands): a compiled export, by default
//     endAllSessionsForUid(uid: string, ctx: { operator: string; reason: string; requestId: string }): Promise<unknown>
//   found in any module under functions/lib (override with END_SESSIONS_MODULE=<path under functions/> and
//   END_SESSIONS_EXPORT=<name>).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

export interface Candidate {
  uid: string;
  accountId: string | null;
  rememberUntil: Record<string, Date>;
}

export interface EndSessionsAdapter {
  listActiveWithRememberKeys(): Promise<Candidate[]>;
  endAll(uid: string, ctx: { operator: string; reason: string; requestId: string }): Promise<unknown>;
}

/** UIDs with at least one remember key whose value is still in the future (a live remembered session). */
export function selectUids(cands: Candidate[], nowMs: number): Candidate[] {
  return cands.filter((c) => Object.values(c.rememberUntil ?? {}).some((v) => v instanceof Date && v.getTime() > nowMs));
}

export interface EndSessionsResult {
  selected: string[];
  ended: string[];
  failed: { uid: string; error: string }[];
}

export async function endRememberedSessions(
  a: EndSessionsAdapter,
  o: { nowMs: number; dryRun: boolean; operator: string; reason: string; runId: string; log: (s: string) => void },
): Promise<EndSessionsResult> {
  const sel = selectUids(await a.listActiveWithRememberKeys(), o.nowMs);
  const res: EndSessionsResult = { selected: sel.map((c) => c.uid), ended: [], failed: [] };
  for (const c of sel) {
    if (o.dryRun) {
      o.log(`would end all sessions of ${c.uid}${c.accountId ? ` (${c.accountId})` : ""}`);
      continue;
    }
    try {
      // One request id per UID and run: a rerun of the same run id is answered from the request record (D3).
      await a.endAll(c.uid, { operator: o.operator, reason: o.reason, requestId: `ops-${o.runId}-${c.uid}` });
      res.ended.push(c.uid);
      o.log(`ended all sessions of ${c.uid}`);
    } catch (e) {
      res.failed.push({ uid: c.uid, error: (e as Error).message });
      o.log(`FAILED ${c.uid}: ${(e as Error).message}`);
    }
  }
  return res;
}

function findExport(libDir: string, name: string): string | null {
  const stack = [libDir];
  while (stack.length) {
    const d = stack.pop()!;
    if (!existsSync(d)) continue;
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (n.endsWith(".js") && new RegExp(`exports\\.${name}\\s*=`).test(readFileSync(p, "utf8"))) return p;
    }
  }
  return null;
}

/** Adapter over the compiled functions (firebase-admin with the operator's ADC, like the other scripts). */
export function functionsAdapter(root: string, project: string): EndSessionsAdapter {
  process.env.GCLOUD_PROJECT = project;
  process.env.GOOGLE_CLOUD_PROJECT = project;
  const functionsDir = resolve(root, "functions");
  const name = process.env.END_SESSIONS_EXPORT || "endAllSessionsForUid";
  const modPath = process.env.END_SESSIONS_MODULE ? resolve(functionsDir, process.env.END_SESSIONS_MODULE) : findExport(resolve(functionsDir, "lib"), name);
  if (!modPath || !existsSync(modPath)) {
    throw new Error(`the functions build has no ${name} export (D3 'all' transaction per UID). It is provided by the 1.26 functions work; build functions after it lands, or set END_SESSIONS_MODULE / END_SESSIONS_EXPORT.`);
  }
  const req = createRequire(modPath);
  const endAll = req(modPath)[name];
  if (typeof endAll !== "function") throw new Error(`${name} in ${modPath} is not a function`);
  const { db } = req(resolve(functionsDir, "lib/lib/firebase.js"));
  return {
    async listActiveWithRememberKeys() {
      const snap = await db.collection("authAccounts").where("status", "==", "active").get();
      return snap.docs
        .map((d: any) => {
          const x = d.data();
          const ru: Record<string, Date> = {};
          for (const [k, v] of Object.entries(x.rememberUntil ?? {})) if (v && typeof (v as any).toDate === "function") ru[k] = (v as any).toDate();
          return { uid: d.id, accountId: x.accountId ?? null, rememberUntil: ru };
        })
        .filter((c: Candidate) => Object.keys(c.rememberUntil).length > 0);
    },
    endAll: (uid, ctx) => endAll(uid, ctx),
  };
}
