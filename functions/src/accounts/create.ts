// 9.1 계정 생성: one code path for adminBulkCreateAccounts, adminCreateAccount and scripts/create-accounts.ts.
// Each account is checked and created only if missing, so a failed run can simply be repeated.
import { db } from "../lib/firebase";
import { recheckStaffInTx, type StaffSession } from "../lib/session";
import { prepareEnsurePositionAccount, type PositionAccountSpec } from "./contract";
import { userRef } from "./model";

export interface EnsureResult {
  created: string[];
  existing: string[];
  conflicts: { accountId: string; reason: string }[];
}

export const FINANCE_SPEC: PositionAccountSpec = { accountId: "finance", accountType: "finance", scopeCode: null, label: "재정부" };

/**
 * `session` is the calling admin (adminBulkCreateAccounts) or "system" (scripts/create-accounts.ts). For an admin the
 * login is re-checked inside EVERY chunk transaction before any write (9.12), so a login quarantined or retired while a
 * long bulk run is in flight stops creating accounts at the next chunk.
 */
export async function ensureAccounts(specs: PositionAccountSpec[], session: StaffSession | "system"): Promise<EnsureResult> {
  const actor = session === "system" ? "system" : { accountId: session.accountId, authUid: session.uid };
  const out: EnsureResult = { created: [], existing: [], conflicts: [] };
  const seen = new Set<string>();
  const list = specs.filter((s) => (seen.has(s.accountId) ? false : (seen.add(s.accountId), true)));
  for (let i = 0; i < list.length; i += 20) {
    const chunk = list.slice(i, i + 20);
    const res = await db.runTransaction(async (tx) => {
      if (session !== "system") await recheckStaffInTx(tx, session);
      const snaps = await Promise.all(chunk.map((s) => tx.get(userRef(s.accountId))));
      const preps = await Promise.all(chunk.map((s) => prepareEnsurePositionAccount(tx, s)));
      const r: EnsureResult = { created: [], existing: [], conflicts: [] };
      chunk.forEach((s, j) => {
        const d = snaps[j].data();
        if (d && (d.accountType !== s.accountType || (d.scopeCode ?? null) !== s.scopeCode)) {
          r.conflicts.push({ accountId: s.accountId, reason: "different_position" });
          return;
        }
        if (preps[j].exists) r.existing.push(s.accountId);
        else if (preps[j].loginIdConflict) r.conflicts.push({ accountId: s.accountId, reason: "login_id_taken" });
        else {
          preps[j].commit(tx, actor);
          r.created.push(s.accountId);
        }
      });
      return r;
    });
    out.created.push(...res.created);
    out.existing.push(...res.existing);
    out.conflicts.push(...res.conflicts);
  }
  return out;
}

/** Specs for every chair/leader account referenced by committees and departments (seeded by the codes module) + finance. */
export async function specsFromFirestore(): Promise<PositionAccountSpec[]> {
  const [cs, ds] = await Promise.all([db.collection("committees").get(), db.collection("departments").get()]);
  const specs: PositionAccountSpec[] = [];
  for (const c of cs.docs) {
    const chairId = c.get("chairId") as string | null;
    if (!chairId || c.get("status") === "closed") continue;
    specs.push({ accountId: chairId, accountType: "chair", scopeCode: c.id, label: `${c.get("name")} 위원장` });
  }
  for (const d of ds.docs) {
    const leaderId = d.get("leaderId") as string | null;
    if (!leaderId || d.get("status") === "closed") continue;
    specs.push({ accountId: leaderId, accountType: "dept", scopeCode: d.id, label: `${d.get("name")} 부장` });
  }
  specs.push(FINANCE_SPEC);
  return specs;
}

/**
 * Specs from seed/account-codes.csv (columns: level,code,parent,name,claimable,account_id). Pure, for the script.
 * Simple CSV: no quoted commas in this file.
 */
export function specsFromCsv(csv: string): PositionAccountSpec[] {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  const header = lines.shift()?.split(",").map((h) => h.trim()) ?? [];
  const col = (n: string) => header.indexOf(n);
  const [iLevel, iCode, iName, iAcc] = [col("level"), col("code"), col("name"), col("account_id")];
  if ([iLevel, iCode, iName, iAcc].some((i) => i < 0)) throw new Error("account-codes.csv: unexpected header");
  const specs: PositionAccountSpec[] = [];
  for (const line of lines) {
    const f = line.split(",").map((x) => x.trim());
    const acc = f[iAcc];
    if (!acc) continue;
    if (f[iLevel] === "committee") specs.push({ accountId: acc, accountType: "chair", scopeCode: f[iCode], label: `${f[iName]} 위원장` });
    else if (f[iLevel] === "department") specs.push({ accountId: acc, accountType: "dept", scopeCode: f[iCode], label: `${f[iName]} 부장` });
  }
  specs.push(FINANCE_SPEC);
  return specs;
}
