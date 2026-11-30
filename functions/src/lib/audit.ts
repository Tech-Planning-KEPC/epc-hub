// Audit log writer (design.md 5.9 auditLogs). Never put secrets (passwords, tokens, codes) in `details`.
import type { Transaction } from "firebase-admin/firestore";
import { db, FieldValue } from "./firebase";

export interface AuditEntry {
  action: string; // e.g. "account.reset", "code.upsert", "csv.export"
  actor: { accountId: string; authUid: string } | "system" | "operator" | "claimant";
  target?: string | null; // e.g. "users/new-life-evangelism"
  reason?: string | null;
  details?: Record<string, unknown>;
}

export function writeAudit(tx: Transaction | null, e: AuditEntry): void | Promise<unknown> {
  const ref = db.collection("auditLogs").doc();
  const doc = { ...e, target: e.target ?? null, reason: e.reason ?? null, at: FieldValue.serverTimestamp() };
  if (tx) {
    tx.create(ref, doc);
    return;
  }
  return ref.create(doc);
}
