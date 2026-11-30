// Admin screens for mail jobs: list failed/retry/unknown jobs, retry a failed job (design.md 7.2 step 4, 11장).
import { MAIL_SEND_SA } from "../lib/serviceAccounts";
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { notFound, precondition } from "../lib/errors";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { pacificDate } from "../shared/time";
import { processJob } from "./send";

const LISTED = ["failed", "retry", "unknown"] as const;
const ms = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : null);

export const adminListMailJobsDef = defineCallable(
  {
    schema: z.object({
      status: z.enum(["failed", "retry", "unknown", "all"]).default("all"),
      limit: z.number().int().min(1).max(200).default(100),
    }),
  },
  async (data, req) => {
    await requireStaff(req, { types: ["admin"] });
    const statuses = data.status === "all" ? [...LISTED] : [data.status];
    const snaps = await Promise.all(
      statuses.map((st) => db.collection("mailJobs").where("status", "==", st).orderBy("updatedAt", "desc").limit(data.limit).get()),
    );
    const items = snaps
      .flatMap((q) => q.docs)
      .map((d) => {
        const j = d.data();
        return {
          id: d.id,
          type: String(j.type),
          address: String(j.address),
          role: j.role === "cc" ? "cc" : "to",
          status: String(j.status),
          attempts: Number(j.attempts ?? 0),
          lastError: j.lastError ? String(j.lastError) : null,
          claimId: j.claimId ?? null,
          updatedAtMs: ms(j.updatedAt),
          nextAttemptAtMs: ms(j.nextAttemptAt),
        };
      })
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      .slice(0, data.limit);
    const counter = await db.doc(`counters/mail-sent-${pacificDate(new Date())}`).get();
    return { items, todaySent: Number(counter.get("count") ?? 0) };
  },
);

/** Put a failed job back in the queue with a fresh retry schedule, then try it once right away. */
export const adminRetryMailJobDef = defineCallable({ schema: z.object({ jobId: z.string().min(1).max(1500) }), options: MAIL_SEND_SA ? { serviceAccount: MAIL_SEND_SA } : undefined }, async (data, req) => {
  const s = await requireStaff(req, { types: ["admin"] });
  const ref = db.doc(`mailJobs/${data.jobId}`);
  await db.runTransaction(async (tx) => {
    const user = await recheckStaffInTx(tx, s);
    const snap = await tx.get(ref);
    if (!snap.exists) notFound("mail_job_not_found");
    if (snap.get("status") !== "failed") precondition("mail_job_not_failed");
    tx.update(ref, {
      status: "retry",
      attempts: 0,
      unknownRetried: false,
      nextAttemptAt: Timestamp.now(),
      lastError: null,
      retriedBy: { accountId: s.accountId, authUid: s.uid },
      updatedAt: FieldValue.serverTimestamp(),
    });
    const a = actorOf(s, user);
    writeAudit(tx, { action: "mail.job.retry", actor: { accountId: a.accountId, authUid: a.authUid }, target: `mailJobs/${data.jobId}` });
  });
  const outcome = await processJob(data.jobId);
  return { outcome };
});
