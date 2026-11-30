// Admin SDK access to the emulators, through the compiled functions package (same firebase-admin app as the
// functions code we call for mail rendering). Build first: npm run build -w functions (e2e-emulators.sh does).
import { createRequire } from "node:module";
import { resolve } from "node:path";
import "./env";

const require = createRequire(import.meta.url);
const LIB = resolve(import.meta.dirname, "../../../functions/lib");
export const fnLib = <T = any>(rel: string): T => require(resolve(LIB, rel)) as T;

const fb = fnLib<{ db: FirebaseFirestore.Firestore }>("lib/firebase.js");
export const db = fb.db;

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, everyMs = 500): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

export const getClaim = async (claimId: string) => (await db.doc(`claims/${claimId}`).get()).data() as any;

export async function claimIdByNo(claimNo: string): Promise<string> {
  return waitFor(`claim ${claimNo}`, async () => {
    const q = await db.collection("claims").where("claimNo", "==", claimNo).limit(1).get();
    return q.empty ? null : q.docs[0].id;
  });
}

/**
 * Rate limits are per IP and every browser here is 127.0.0.1: reset them between tests
 * (rateLimits: lib/rateLimit; claimantLimits: submit quota 30 per IP per day, claimant/decisions).
 */
export async function clearRateLimits() {
  const snaps = await Promise.all(["rateLimits", "claimantLimits"].map((c) => db.collection(c).get()));
  const w = db.bulkWriter();
  snaps.flatMap((s) => s.docs).forEach((d) => w.delete(d.ref));
  await w.close();
}
