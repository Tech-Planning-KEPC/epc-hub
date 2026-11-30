// Seed committees / departments / item codes into Firestore (design.md 4.1, 5.1–5.3, 17.3 A11·P5).
//
// Usage (Node 22.18+ runs .ts directly):
//   # emulator
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/seed-codes.ts --project demo-epc
//   # real project (uses Application Default Credentials: `gcloud auth application-default login`)
//   node scripts/seed-codes.ts --project epc-claims-dev
//   GOOGLE_CLOUD_PROJECT=epc-claims-dev node scripts/seed-codes.ts
// Options:
//   --csv <path>        use this CSV instead of the default
//   --update-names      overwrite names of existing docs with the CSV names (default: keep current names,
//                       because finance may have renamed items after seeding, 4.2)
//   --dry-run           print what would change, write nothing
//
// Source: seed/private/account-codes.private.csv if it exists (real names, not in git), else
// seed/account-codes.csv (masked names). Columns: level,code,parent,name,claimable,account_id.
// slug = account_id for departments, account_id minus "-chair" for committees. Empty account_id = no account
// (chairId/leaderId null).
//
// Idempotent: creates missing docs; for existing docs it only fills missing fields (and names with
// --update-names). It never deletes anything and never touches usedCount, active, redirect or status.
// Position accounts themselves are created by adminBulkCreateAccounts (accounts module), not here.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, type Firestore } from "firebase-admin/firestore";

export interface CodeRow {
  level: "committee" | "department" | "item";
  code: string;
  parent: string;
  name: string;
  claimable: boolean;
  accountId: string;
}

/** Minimal RFC 4180 line parser (quoted fields with commas and doubled quotes). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export function parseCodesCsv(text: string): CodeRow[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const idx = (k: string) => {
    const i = header.indexOf(k);
    if (i < 0) throw new Error(`CSV header missing column: ${k}`);
    return i;
  };
  const [L, C, P, N, CL, A] = ["level", "code", "parent", "name", "claimable", "account_id"].map(idx);
  const rows: CodeRow[] = lines.slice(1).map((line, n) => {
    const f = parseCsvLine(line);
    const level = f[L]?.trim();
    if (level !== "committee" && level !== "department" && level !== "item") throw new Error(`line ${n + 2}: bad level ${level}`);
    return {
      level,
      code: f[C].trim(),
      parent: (f[P] ?? "").trim(),
      name: (f[N] ?? "").normalize("NFC").replace(/\s+/g, " ").trim(),
      claimable: (f[CL] ?? "").trim().toUpperCase() === "Y",
      accountId: (f[A] ?? "").trim(),
    };
  });
  validateRows(rows);
  return rows;
}

function validateRows(rows: CodeRow[]) {
  const seen = new Set<string>();
  const committees = new Set(rows.filter((r) => r.level === "committee").map((r) => r.code));
  const departments = new Set(rows.filter((r) => r.level === "department").map((r) => r.code));
  for (const r of rows) {
    if (seen.has(r.code)) throw new Error(`duplicate code ${r.code}`);
    seen.add(r.code);
    if (!r.name) throw new Error(`${r.code}: empty name`);
    if (r.level === "committee") {
      if (!/^[1-9]\d{0,2}$/.test(r.code)) throw new Error(`${r.code}: bad committee code`);
      if (r.accountId && !r.accountId.endsWith("-chair")) throw new Error(`${r.code}: committee account must end with -chair`);
    } else if (r.level === "department") {
      if (!/^[1-9]\d{0,2}\.\d$/.test(r.code) || r.code.split(".")[0] !== r.parent) throw new Error(`${r.code}: bad department code`);
      if (!committees.has(r.parent)) throw new Error(`${r.code}: unknown committee ${r.parent}`);
    } else {
      if (!/^[1-9]\d{0,2}\.\d\d{2,6}$/.test(r.code) || !r.code.startsWith(r.parent)) throw new Error(`${r.code}: bad item code`);
      if (!departments.has(r.parent)) throw new Error(`${r.code}: unknown department ${r.parent}`);
    }
    if (r.accountId && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(r.accountId)) throw new Error(`${r.code}: bad account id`);
    // 5.1/5.2: a claimable committee/department always has its account.
    if (r.level !== "item" && r.claimable && !r.accountId) throw new Error(`${r.code}: claimable but no account_id`);
  }
}

export interface SeedOptions {
  updateNames?: boolean;
  dryRun?: boolean;
  log?: (msg: string) => void;
}

export interface SeedReport {
  created: number;
  filled: number;
  renamed: number;
  unchanged: number;
}

const SEEDED_BY = "seed";

/** Build the full doc for a row (used when the doc does not exist yet). */
function newDoc(r: CodeRow, ts: FieldValue): { path: string; doc: Record<string, unknown> } {
  if (r.level === "committee") {
    return {
      path: `committees/${r.code}`,
      doc: {
        code: r.code,
        name: r.name,
        slug: r.accountId ? r.accountId.replace(/-chair$/, "") : "",
        sortOrder: Number(r.code),
        claimable: r.claimable,
        active: true,
        status: "active",
        chairId: r.accountId || null,
        updatedAt: ts,
        updatedBy: SEEDED_BY,
      },
    };
  }
  if (r.level === "department") {
    return {
      path: `departments/${r.code}`,
      doc: {
        code: r.code,
        committeeCode: r.parent,
        name: r.name,
        slug: r.accountId,
        sortOrder: Number(r.code.split(".")[1]),
        claimable: r.claimable,
        active: true,
        status: "active",
        leaderId: r.accountId || null,
        redirectVersion: 0,
        redirect: null,
        updatedAt: ts,
        updatedBy: SEEDED_BY,
      },
    };
  }
  return {
    path: `itemCodes/${r.code}`,
    doc: {
      code: r.code,
      departmentCode: r.parent,
      committeeCode: r.parent.split(".")[0],
      name: r.name,
      claimable: r.claimable,
      active: true,
      usedCount: 0,
      createdAt: ts,
      createdBy: SEEDED_BY,
      updatedAt: ts,
      updatedBy: SEEDED_BY,
    },
  };
}

/** Fields never overwritten on existing docs (live state owned by the app). */
const PROTECTED = new Set(["usedCount", "active", "status", "redirect", "redirectVersion", "createdAt", "createdBy", "updatedAt", "updatedBy"]);

export async function seedCodes(db: Firestore, rows: CodeRow[], opts: SeedOptions = {}): Promise<SeedReport> {
  const log = opts.log ?? (() => {});
  const report: SeedReport = { created: 0, filled: 0, renamed: 0, unchanged: 0 };
  const ts = FieldValue.serverTimestamp();
  const planned = rows.map((r) => newDoc(r, ts));
  // Read in chunks, write in batches of up to 400.
  for (let i = 0; i < planned.length; i += 200) {
    const chunk = planned.slice(i, i + 200);
    const snaps = await db.getAll(...chunk.map((p) => db.doc(p.path)));
    const batch = db.batch();
    let writes = 0;
    chunk.forEach((p, j) => {
      const snap = snaps[j];
      if (!snap.exists) {
        report.created++;
        log(`create ${p.path} ${p.doc.name}`);
        batch.create(snap.ref, p.doc);
        writes++;
        return;
      }
      const cur = snap.data() as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(p.doc)) {
        if (PROTECTED.has(k)) continue;
        if (k === "name") {
          if (opts.updateNames && cur.name !== v) {
            patch.name = v;
            report.renamed++;
          }
          continue;
        }
        if (cur[k] === undefined || cur[k] === "" || (cur[k] === null && v !== null && (k === "chairId" || k === "leaderId"))) {
          if (cur[k] !== v) patch[k] = v;
        }
      }
      if (Object.keys(patch).length === 0) {
        report.unchanged++;
        return;
      }
      if (!("name" in patch) || Object.keys(patch).length > 1) report.filled++;
      log(`update ${p.path} ${JSON.stringify(patch)}`);
      batch.update(snap.ref, { ...patch, updatedAt: ts, updatedBy: SEEDED_BY });
      writes++;
    });
    if (writes > 0 && !opts.dryRun) await batch.commit();
  }
  return report;
}

export function defaultCsvPath(root: string): string {
  const priv = resolve(root, "seed/private/account-codes.private.csv");
  return existsSync(priv) ? priv : resolve(root, "seed/account-codes.csv");
}

export function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function initAdmin(args: string[]): Firestore {
  const projectId = argValue(args, "--project") ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  if (!projectId) throw new Error("Give --project <id> or set GOOGLE_CLOUD_PROJECT");
  if (getApps().length === 0) initializeApp({ projectId });
  const target = process.env.FIRESTORE_EMULATOR_HOST ? `emulator ${process.env.FIRESTORE_EMULATOR_HOST}` : "REAL project";
  console.log(`Firestore: ${target} (${projectId})`);
  return getFirestore();
}

async function main() {
  const args = process.argv.slice(2);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const csvPath = argValue(args, "--csv") ?? defaultCsvPath(root);
  const rows = parseCodesCsv(readFileSync(csvPath, "utf8"));
  const count = (l: CodeRow["level"]) => rows.filter((r) => r.level === l).length;
  console.log(`CSV: ${csvPath} — committees ${count("committee")}, departments ${count("department")}, items ${count("item")}`);
  const db = initAdmin(args);
  const dryRun = args.includes("--dry-run");
  const report = await seedCodes(db, rows, {
    updateNames: args.includes("--update-names"),
    dryRun,
    log: dryRun ? console.log : undefined,
  });
  console.log(`${dryRun ? "[dry run] " : ""}created ${report.created}, filled ${report.filled}, renamed ${report.renamed}, unchanged ${report.unchanged}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
