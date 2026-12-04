import { createHash } from "node:crypto";
import type { Transaction } from "firebase-admin/firestore";
import { db, Timestamp } from "../lib/firebase";
import { pacificDate } from "../shared/time";

export const SIGNATURE_INFER_LIMITS = { holderHour: 5, holderDay: 15, projectDay: 100 } as const;

export async function chargeSignatureInference(tx: Transaction, accountId: string, holderRound: number, nowMs: number) {
  const day = pacificDate(new Date(nowMs));
  const hour = Math.floor(nowMs / 3_600_000); // Absolute consecutive hours; PT date applies to daily limits.
  const scope = createHash("sha256").update(JSON.stringify([accountId, holderRound])).digest("hex");
  const bucket = db.collection("signatureQuotas");
  const refs = [bucket.doc(`${scope}_h_${hour}`), bucket.doc(`${scope}_d_${day}`), bucket.doc(`project_${day}`)];
  const limits = Object.values(SIGNATURE_INFER_LIMITS);
  const counts = (await tx.getAll(...refs)).map((snap, i) => {
    const count = snap.get("count") ?? 0;
    return Number.isSafeInteger(count) && count >= 0 ? count : limits[i];
  });
  if (counts.some((count, i) => count >= limits[i])) return false;
  refs.forEach((ref, i) => tx.set(ref, {
    count: counts[i] + 1,
    expiresAt: Timestamp.fromMillis(nowMs + 3 * 86_400_000),
  }));
  return true;
}
