// 9.4 계정 리셋 (3 steps), 9.5 긴급 격리, 9.9 정지, 9.12 정지 해제. Every revoke uses the common transition (revoke.ts).
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import type { MailRecipient } from "../shared/types";
import { pacificDate } from "../shared/time";
import { isValidReason } from "../shared/claimRules";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { fail, invalid, notFound, precondition } from "../lib/errors";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { LIMITS } from "../shared/constants";
import {
  ADMINS_RECIPIENT,
  accountRecipient,
  committeeOfScope,
  getUserTx,
  holderRef,
  notifyEmailsCol,
  requestRef,
  requireAccountId,
  userRef,
  type UserDoc,
} from "./model";
import { checkRevoke, commitRevoke, disableRetiredLogin, disableRetiredLoginsOf, readRoleCounters } from "./revoke";
import { REAUTH_SECONDS } from "./registration";
import { voidLoginProofs } from "./loginIds";

const reasonSchema = z.string().max(200);
const requireReason = (r: string) => {
  if (!isValidReason(r)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  return r.trim();
};

/** mailEvents doc id used by lib/mailEvents for a dedupe key. */
const mailEventIdFor = (key: string) => key.replace(/[\/]/g, "_");

export type ResetOutcome =
  | { accountId: string; result: "reset" }
  | { accountId: string; result: "blocked"; reason: "open_assignments" | "finance_open_work"; openCount: number; openClaims: { claimId: string; claimNo: string; status: string }[] }
  | { accountId: string; result: "error"; reason: string };

/** Claims currently assigned to the account (for the blocked-reset screen). */
async function openClaimsOf(accountId: string) {
  const snap = await db.collection("claims").where("currentAssigneeIds", "array-contains", accountId).limit(50).get();
  return snap.docs.map((d) => ({ claimId: d.id, claimNo: String(d.get("claimNo") ?? d.id), status: String(d.get("status")) }));
}

/** Step 1 (one transaction): guards, or the revoke to `resetting` (9.4 1단계). */
async function resetStep1(s: StaffSession, id: string, reason: string) {
  const blockedKey = `reset_blocked:${id}:${pacificDate(new Date())}`;
  return db.runTransaction(async (tx) => {
    await recheckStaffInTx(tx, s);
    const u = await getUserTx(tx, id);
    if (!u) notFound("account_not_found");
    const c = await readRoleCounters(tx);
    const redirects = await tx.get(db.collection("departments").where("redirect.toId", "==", id));
    const mailSnap = await tx.get(db.doc(`mailEvents/${mailEventIdFor(blockedKey)}`));
    if (u.status === "closed") precondition("account_closed", "종료된 계정입니다.");
    // Resume a half-finished reset (step 2/3 failed earlier).
    if (u.status === "resetting" && u.resettingFor !== "quarantine") return { kind: "resume" as const };
    if (s.accountId === id) precondition("self_action", "자기 계정은 리셋할 수 없습니다.");
    if (!redirects.empty) precondition("redirect_target", "다른 부서의 리다이렉트 대상입니다. 위원장이 먼저 해제해야 합니다.");
    let blocked: { reason: "open_assignments" | "finance_open_work"; openCount: number } | null = null;
    if ((u.accountType === "dept" || u.accountType === "chair") && (u.openAssignments ?? 0) > 0) {
      blocked = { reason: "open_assignments", openCount: u.openAssignments };
    }
    if (u.accountType === "finance" && u.status === "active" && c.finance.activeAccounts - 1 <= 0 && c.finance.openWork > 0) {
      blocked = { reason: "finance_open_work", openCount: c.finance.openWork };
    }
    if (blocked) {
      // 9.4: ask the holder to finish the work (cc admins), once per account per Pacific day.
      if (!mailSnap.exists) {
        const holderActive = u.status === "active";
        enqueueMail(tx, {
          type: "reset_blocked_pending",
          to: holderActive ? [accountRecipient(u)] : [ADMINS_RECIPIENT],
          cc: holderActive ? [ADMINS_RECIPIENT] : [],
          data: { accountId: id, openCount: blocked.openCount },
          dedupeKey: blockedKey,
        });
      }
      return { kind: "blocked" as const, ...blocked };
    }
    checkRevoke(u, c, "reset", s.accountId);
    const { retiredUid } = commitRevoke(tx, u, c, {
      newStatus: "resetting",
      extra: { resettingFor: "reset" },
      audit: { action: "account.reset.start", actor: { accountId: s.accountId, authUid: s.uid }, reason, details: { previousStatus: u.status } },
    });
    return { kind: "revoked" as const, retiredUid };
  });
}

/** Step 3 (one transaction): back to unregistered with a new holder round (9.4 3단계). */
async function resetStep3(s: StaffSession | "system", id: string, reason: string) {
  await db.runTransaction(async (tx) => {
    if (s !== "system") await recheckStaffInTx(tx, s);
    const u = await getUserTx(tx, id);
    if (!u || u.status !== "resetting" || u.resettingFor === "quarantine") precondition("not_resetting");
    const [emails, reqs, settings] = await Promise.all([
      tx.get(notifyEmailsCol(id)),
      tx.get(db.collection("registrationRequests").where("accountId", "==", id)),
      tx.get(db.doc("settings/app")),
    ]);
    const chair = await chairOfTx(tx, u);
    const days = Number(settings.get("initialLoginDays") ?? LIMITS.initialLoginDays) || LIMITS.initialLoginDays;
    for (const e of emails.docs) {
      tx.delete(e.ref);
      if (e.get("status") === "verified") {
        enqueueMail(tx, { type: "notify_email_removed", to: [{ kind: "address", email: String(e.get("email")) }], data: { accountId: id, by: "admin", cause: "reset" } });
      }
    }
    for (const r of reqs.docs) {
      if (["pending", "approved"].includes(r.get("status"))) tx.update(requestRef(r.id), { status: "superseded", updatedAt: FieldValue.serverTimestamp() });
    }
    tx.set(holderRef(id, u.holderRound), { round: u.holderRound, endedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.update(userRef(id), {
      status: "unregistered",
      resettingFor: null,
      holderRound: u.holderRound + 1,
      holderName: null,
      holderPhone: null,
      registrationRequestNo: (u.registrationRequestNo ?? 0) + 1,
      initialLoginUntil: Timestamp.fromMillis(Date.now() + days * 86400_000),
      initialLoginFailures: 0,
      operatorRecoveryId: null,
      // 9.2/9.4: a new holder round needs a new grant, a new handover and a fresh login-mail proof.
      registrationGrantNo: (u.registrationGrantNo ?? 0) + 1,
      mailboxHandover: null,
      currentRegistrationRequestId: null,
      loginMailRemovedVersion: null,
      ...voidLoginProofs(tx, u),
    });
    writeAudit(tx, {
      action: "account.reset",
      actor: s === "system" ? "system" : { accountId: s.accountId, authUid: s.uid },
      target: `users/${id}`,
      reason,
      details: { previousHolderName: u.holderName, previousHolderRound: u.holderRound, newHolderRound: u.holderRound + 1, removedEmails: emails.size },
    });
    // 9.4 step 3: tell the committee chair (admins when the chair account is missing or not active).
    if (u.accountType === "dept") {
      const to: MailRecipient[] = chair && chair.status === "active" && chair.authUid ? [accountRecipient(chair)] : [ADMINS_RECIPIENT];
      enqueueMail(tx, { type: "leader_account_reset", to, data: { accountId: id, label: u.label, departmentCode: u.scopeCode } });
    }
  });
}

async function chairOfTx(tx: Transaction, u: UserDoc): Promise<UserDoc | null> {
  if (u.accountType !== "dept") return null;
  const cc = committeeOfScope(u.scopeCode);
  if (!cc) return null;
  const chairId = (await tx.get(db.doc(`committees/${cc}`))).get("chairId") as string | null;
  return chairId ? getUserTx(tx, chairId) : null;
}

export async function resetOne(s: StaffSession, id: string, reason: string): Promise<ResetOutcome> {
  const step1 = await resetStep1(s, id, reason);
  if (step1.kind === "blocked") {
    return { accountId: id, result: "blocked", reason: step1.reason, openCount: step1.openCount, openClaims: await openClaimsOf(id) };
  }
  // Step 2: disable the retired Auth user(s). If this fails the account stays `resetting` (login blocked).
  const ok = step1.kind === "revoked" ? (await disableRetiredLogin(step1.retiredUid)) && (await disableRetiredLoginsOf(id)) : await disableRetiredLoginsOf(id);
  if (!ok) fail("unavailable", "reset_incomplete", "리셋을 끝내지 못했습니다. 다시 눌러 주세요.");
  await resetStep3(s, id, reason);
  return { accountId: id, result: "reset" };
}

export const adminResetAccountDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), reason: reasonSchema }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    return resetOne(s, requireAccountId(data.accountId), requireReason(data.reason));
  },
);

/** 연말 일괄 리셋: reset what can be reset, list the rest with reasons (blocked ones get the request mail). */
export const adminBulkResetAccountsDef = defineCallable(
  { schema: z.object({ accountIds: z.array(z.string().max(100)).min(1).max(100), reason: reasonSchema }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const reason = requireReason(data.reason);
    const results: ResetOutcome[] = [];
    for (const raw of [...new Set(data.accountIds)]) {
      const id = requireAccountId(raw);
      try {
        results.push(await resetOne(s, id, reason));
      } catch (e) {
        const r = (e as { details?: { reason?: string } }).details?.reason ?? "error";
        results.push({ accountId: id, result: "error", reason: r });
      }
    }
    return { results };
  },
);

/** 9.5 긴급 격리: revoke now, no open-work limit; last admin protected; last finance -> daily alarm (6.7). */
export const adminQuarantineAccountDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), reason: reasonSchema }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    const reason = requireReason(data.reason);
    const retiredUid = await quarantineTx({ accountId: s.accountId, authUid: s.uid }, id, reason, s);
    await disableRetiredLogin(retiredUid);
    return { quarantined: true };
  },
);

/** Shared by the callable and the daily email check (system actor). */
export async function quarantineTx(actor: { accountId: string; authUid: string } | "system", id: string, reason: string, s: StaffSession | null) {
  return db.runTransaction(async (tx) => {
    if (s) await recheckStaffInTx(tx, s);
    const u = await getUserTx(tx, id);
    if (!u) notFound("account_not_found");
    const c = await readRoleCounters(tx);
    if (u.status === "closed") precondition("account_closed");
    if (u.status === "resetting") precondition("already_resetting", "이미 격리되었거나 리셋 중입니다.");
    const chk = checkRevoke(u, c, "quarantine", s ? s.accountId : null);
    const { retiredUid } = commitRevoke(tx, u, c, {
      newStatus: "resetting",
      extra: { resettingFor: "quarantine" },
      audit: { action: "account.quarantine", actor, reason, details: { previousStatus: u.status } },
    });
    if (chk.lastFinanceAlarm) {
      enqueueMail(tx, { type: "last_finance_quarantined", to: [ADMINS_RECIPIENT, { kind: "ops" }], data: { openWork: c.finance.openWork } });
    }
    return retiredUid;
  });
}

/** 9.9 정지: finance and admin accounts only; same open-work rule as reset; last admin protected. */
export const adminSetAccountStatusDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), status: z.literal("disabled"), reason: reasonSchema }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    const reason = requireReason(data.reason);
    const retiredUid = await db.runTransaction(async (tx) => {
      await recheckStaffInTx(tx, s);
      const u = await getUserTx(tx, id);
      if (!u) notFound("account_not_found");
      const c = await readRoleCounters(tx);
      const reqs = await tx.get(db.collection("registrationRequests").where("accountId", "==", id));
      if (u.accountType !== "finance" && u.accountType !== "admin") precondition("cannot_suspend_position", "부장·위원장 계정은 정지하지 않습니다. 리셋을 쓰세요.");
      if (!["active", "unregistered", "pending_approval"].includes(u.status)) precondition("invalid_status", "지금 상태에서는 정지할 수 없습니다.");
      checkRevoke(u, c, "suspend", s.accountId);
      for (const r of reqs.docs) {
        if (["pending", "approved"].includes(r.get("status"))) tx.update(requestRef(r.id), { status: "superseded", updatedAt: FieldValue.serverTimestamp() });
      }
      return commitRevoke(tx, u, c, {
        newStatus: "disabled",
        extra: { registrationRequestNo: (u.registrationRequestNo ?? 0) + 1, resettingFor: null },
        audit: { action: "account.suspend", actor: { accountId: s.accountId, authUid: s.uid }, reason, details: { previousStatus: u.status } },
      }).retiredUid;
    });
    await disableRetiredLogin(retiredUid);
    return { status: "disabled" };
  },
);

/**
 * 9.12 정지 해제: never relinks the old login. The account becomes pending_approval with a registration request
 * that an admin approves (holder check + one verified notify email) -> registration link -> new login (9.11).
 */
export const adminReactivateAccountDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), reason: reasonSchema.optional() }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    const requestId = db.collection("registrationRequests").doc().id;
    await db.runTransaction(async (tx) => {
      await recheckStaffInTx(tx, s);
      const u = await getUserTx(tx, id);
      if (!u) notFound("account_not_found");
      const emails = await tx.get(notifyEmailsCol(id).where("status", "==", "verified"));
      if (u.status !== "disabled") precondition("not_disabled", "정지된 계정이 아닙니다.");
      if (emails.empty) precondition("no_verified_email", "확인된 알림 이메일이 없습니다. 계정을 리셋해 새로 등록해 주세요.");
      const requestNo = (u.registrationRequestNo ?? 0) + 1;
      tx.update(userRef(id), { status: "pending_approval", registrationRequestNo: requestNo, currentRegistrationRequestId: requestId });
      tx.create(requestRef(requestId), {
        kind: "registration",
        source: "reactivation",
        accountId: id,
        accountType: u.accountType,
        scopeCode: u.scopeCode,
        label: u.label,
        committeeCode: null,
        approverType: "admin",
        approverAccountId: null,
        holderRound: u.holderRound,
        requestNo,
        linkNo: 0,
        status: "pending",
        applicant: { name: u.holderName ?? "", phone: u.holderPhone ?? "", emails: emails.docs.map((e) => String(e.get("email"))) },
        decision: null,
        delivery: null,
        escalatedAt: null,
        linkSentAt: null,
        completedAt: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      writeAudit(tx, { action: "account.reactivate", actor: { accountId: s.accountId, authUid: s.uid }, target: `users/${id}`, reason: data.reason?.trim() || null, details: { requestId } });
    });
    return { requestId, status: "pending_approval" };
  },
);
