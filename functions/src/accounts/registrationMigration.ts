// 1.19 migration of registrations (design 9.14.4 "지금 화면에 이미 있는 계정의 이행", 9.14.10 B 이행 순서).
// Run AFTER the 1.19 functions are deployed (they already refuse the old entry points: initialLogin,
// verifyInitialLogin, adminReissueRegistration and old register tokens / links without an approval generation).
//   1. Old registration requests (source initial, no personal-email reservation) that are pending or approved with an
//      unused link -> superseded; the account goes back to unregistered; the applicant gets "새 방식으로 다시 신청해
//      주세요" at the addresses they had verified. Open credential ops of those requests -> superseded.
//   2. initialLoginChallenges -> deleted (pending security code mails are then cancelled at send time).
//   3. users fields initialLoginUntil, initialLoginFailures, currentInitialChallengeId, registrationGrantNo -> deleted.
//      Mailbox handovers stay; they keep counting only when holder round + login id version match (handoverValid).
// One transaction per request / account; running it again changes nothing (idempotent). Called by
// scripts/migrate-registration-1-19.ts.
import { db, FieldValue } from "../lib/firebase";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { getUserTx, opRef, requestRef, userRef, type CredentialOpDoc } from "./model";
import type { RegDoc } from "./registration";

export interface RegistrationMigrationReport {
  voidedRequests: string[];
  supersededOps: string[];
  deletedChallenges: number;
  cleanedAccounts: string[];
  notified: number;
}

const OLD_FIELDS = ["initialLoginUntil", "initialLoginFailures", "currentInitialChallengeId", "registrationGrantNo"] as const;

export async function migrateRegistration119(opts: { dryRun?: boolean } = {}): Promise<RegistrationMigrationReport> {
  const out: RegistrationMigrationReport = { voidedRequests: [], supersededOps: [], deletedChallenges: 0, cleanedAccounts: [], notified: 0 };
  const dry = !!opts.dryRun;

  // 1. old open registration requests
  const open = await db.collection("registrationRequests").where("status", "in", ["pending", "approved"]).get();
  for (const d of open.docs) {
    const r0 = d.data() as RegDoc;
    if (r0.kind !== "registration" || r0.source !== "initial" || r0.alias) continue;
    const res = await db.runTransaction(async (tx) => {
      const r = (await tx.get(requestRef(d.id))).data() as RegDoc | undefined;
      if (!r || r.kind !== "registration" || r.source !== "initial" || r.alias || (r.status !== "pending" && r.status !== "approved")) return null;
      const u = await getUserTx(tx, r.accountId);
      const opId = u?.credentialControl?.opId ?? null;
      const op = opId ? (((await tx.get(opRef(opId))).data() as CredentialOpDoc | undefined) ?? null) : null;
      const opToClose = op && op.status === "open" && op.kind === "registration" && op.ref.requestId === d.id ? op : null;
      const emails = [...new Set(r.applicant?.emails ?? [])];
      if (dry) return { op: opToClose?.opId ?? null, mails: emails.length };
      tx.update(requestRef(d.id), { status: "superseded", cancelCause: "migration_1_19", updatedAt: FieldValue.serverTimestamp() });
      if (u && u.status === "pending_approval" && u.registrationRequestNo === r.requestNo && u.holderRound === r.holderRound) {
        tx.update(userRef(u.accountId), {
          status: "unregistered",
          registrationRequestNo: (u.registrationRequestNo ?? 0) + 1,
          currentRegistrationRequestId: null,
          holderName: null,
          holderPhone: null,
        });
      }
      if (opToClose) tx.update(opRef(opToClose.opId), { status: "superseded", needsCleanup: true });
      for (const email of emails) {
        enqueueMail(tx, { type: "registration_reapply", to: [{ kind: "address", email }], data: { accountId: r.accountId, label: r.label } });
      }
      writeAudit(tx, { action: "registration.migrate_void", actor: "system", target: `users/${r.accountId}`, details: { requestId: d.id, from: r.status } });
      return { op: opToClose?.opId ?? null, mails: emails.length };
    });
    if (!res) continue;
    out.voidedRequests.push(d.id);
    if (res.op) out.supersededOps.push(res.op);
    out.notified += res.mails;
  }

  // 2. initial login challenges
  const ch = await db.collection("initialLoginChallenges").get();
  out.deletedChallenges = ch.size;
  if (!dry) {
    for (let i = 0; i < ch.docs.length; i += 400) {
      const b = db.batch();
      ch.docs.slice(i, i + 400).forEach((x) => b.delete(x.ref));
      await b.commit();
    }
  }

  // 3. removed users fields
  const users = await db.collection("users").get();
  for (const u of users.docs) {
    if (!OLD_FIELDS.some((f) => u.get(f) !== undefined)) continue;
    out.cleanedAccounts.push(u.id);
    if (!dry) await u.ref.update(Object.fromEntries(OLD_FIELDS.map((f) => [f, FieldValue.delete()])));
  }
  return out;
}
