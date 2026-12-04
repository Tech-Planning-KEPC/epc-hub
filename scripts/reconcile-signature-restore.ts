// Reconcile a detached Firestore restore against the external Q70 deletion journal.
// Keep SIGNATURE_RESTORE_HOLD=1 until the operations checklist in design §6.12.4 is complete.
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { FieldPath, getFirestore, type DocumentReference, type Query } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { createHash } from "node:crypto";
import { operatorOf, parseArgs } from "./accounts-cli.ts";

type Kind = "holder" | "saved";
type Marker = "prepared" | "confirmed" | "cancelled";
type RecordMeta = { key: string; subjectHash: string; marker: Marker; kind: Kind };
const hex = /^[a-f0-9]{64}$/;
const hashSubject = (kind: Kind, id: string, round: number, signatureId?: string) =>
  createHash("sha256").update(JSON.stringify([kind, id, round, signatureId ?? null])).digest("hex");

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = args.project;
  const database = args.database;
  if (project !== "epc-claims-dev" || typeof database !== "string" ||
      !/^[a-z][a-z0-9-]{2,61}[a-z0-9]$/.test(database) || database === "default") {
    throw new Error("Usage: SIGNATURE_RESTORE_HOLD=1 node scripts/reconcile-signature-restore.ts --project epc-claims-dev --database <detached-restore> [--apply --operator <operator-email>]");
  }
  if (args.apply === true && process.env.SIGNATURE_RESTORE_HOLD !== "1") throw new Error("Restore hold is required to apply.");
  const operator = args.apply === true ? operatorOf(args).trim() : null;
  if (operator !== null && !/^[^\s@]+@[^\s@]+$/.test(operator)) throw new Error("An operator email is required.");
  const app = initializeApp({ projectId: project, credential: applicationDefault() });
  const db = getFirestore(app, database);
  const bucket = getStorage(app).bucket(`${project}-signature-ledger`);
  const [files] = await bucket.getFiles({ prefix: "v1/" });
  const entries = new Map<string, { subjectHash: string; seen: Set<Marker>; kind: Kind }>();
  for (const file of files) {
    const match = /^v1\/([a-f0-9]{64})\/(prepared|confirmed|cancelled)\.json$/.exec(file.name);
    if (!match) throw new Error("Unexpected journal entry.");
    const [data] = await file.download();
    const record = JSON.parse(data.toString("utf8")) as RecordMeta;
    if (!hex.test(record.subjectHash) || record.key !== match[1] || record.marker !== match[2] ||
        !["holder", "saved"].includes(record.kind)) throw new Error("Invalid journal entry.");
    const entry = entries.get(record.key) ?? { subjectHash: record.subjectHash, seen: new Set<Marker>(), kind: record.kind };
    if (entry.subjectHash !== record.subjectHash || entry.kind !== record.kind) throw new Error("Inconsistent journal entry.");
    entry.seen.add(record.marker);
    entries.set(record.key, entry);
  }

  const hard = new Set<string>();
  const unresolved = new Set<string>();
  const cancelled = new Set<string>();
  for (const [key, entry] of entries) {
    const receipt = await db.doc(`signatureDeletions/${key}`).get();
    if (entry.seen.has("confirmed") ||
        (receipt.exists && receipt.get("subjectHash") === entry.subjectHash)) {
      hard.add(entry.subjectHash);
    } else if (entry.seen.has("cancelled")) {
      cancelled.add(entry.subjectHash);
    } else {
      // Absence in a detached backup also occurs if the commit happened after that backup.
      unresolved.add(entry.subjectHash);
    }
  }
  hard.forEach((subject) => { unresolved.delete(subject); cancelled.delete(subject); });
  unresolved.forEach((subject) => cancelled.delete(subject));

  async function scan(query: Query, each: (path: DocumentReference, data: Record<string, unknown>) => void) {
    let page = await query.orderBy(FieldPath.documentId()).limit(400).get();
    while (!page.empty) {
      for (const row of page.docs) each(row.ref, row.data());
      page = await query.orderBy(FieldPath.documentId()).startAfter(page.docs[page.docs.length - 1]).limit(400).get();
    }
  }

  const remove = new Map<string, DocumentReference>();
  const byHolder = (ref: DocumentReference, data: Record<string, unknown>) => {
    if (typeof data.accountId === "string" && typeof data.holderRound === "number" &&
        hard.has(hashSubject("holder", data.accountId, data.holderRound))) remove.set(ref.path, ref);
  };
  await scan(db.collectionGroup("approvalProofs"), byHolder);
  await scan(db.collection("signatureOperations"), byHolder);
  for (const col of ["signatureLibrary", "signatureCounts", "signatureConsents"]) {
    await scan(db.collectionGroup(col), (ref) => {
      const parts = ref.path.split("/");
      if (parts[0] !== "users" || parts[2] !== "holders" || parts.length !== 6) return;
      const holderHash = hashSubject("holder", parts[1], Number(parts[3]));
      if (hard.has(holderHash) || (col === "signatureLibrary" && hard.has(hashSubject("saved", parts[1], Number(parts[3]), ref.id)))) {
        remove.set(ref.path, ref);
      }
    });
  }
  // Confirmed holder blocks also protect cases where an old user/holder is restored without any remaining proof.
  const blocks = [...hard, ...unresolved, ...cancelled];
  console.log(JSON.stringify({ mode: args.apply === true ? "apply" : "dry-run", confirmed: hard.size, pendingReview: unresolved.size, cancelledReview: cancelled.size, deleteCount: remove.size }));
  if (args.apply !== true) return;
  for (let i = 0; i < blocks.length; i += 400) {
    const batch = db.batch();
    for (const id of blocks.slice(i, i + 400)) batch.set(db.doc(`signatureRestoreBlocks/${id}`), {
      reason: hard.has(id) ? "journal_confirmed" : cancelled.has(id) ? "cancelled_review" : "journal_pending",
    });
    await batch.commit();
  }
  const refs = [...remove.values()];
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    refs.slice(i, i + 400).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
  await db.collection("auditLogs").add({
    action: "signature.restore.reconciled", actor: "operator", at: new Date(),
    details: { operator, confirmed: hard.size, pendingReview: unresolved.size, cancelledReview: cancelled.size, deleted: refs.length },
  });
  console.log("Reconciliation complete. Review both pending and cancelled-review blocks and verify account links before clearing restore hold.");
}

main().catch(() => {
  console.error("Signature restore reconciliation failed. Keep restore hold in place.");
  process.exitCode = 1;
});
