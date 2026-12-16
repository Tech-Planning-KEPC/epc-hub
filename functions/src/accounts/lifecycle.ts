// 9.5 긴급 격리, 9.9 정지, 9.12 정지 해제. Every revoke uses the common transition (revoke.ts).
// Account reset (9.4 / 9.14.3 초기화) lives in reset.ts (resetAccounts); the old adminResetAccount /
// adminBulkResetAccounts entry points are gone.
import { readRetireDevicesTx } from "./remember";
import { z } from "zod";
import { isValidReason } from "../shared/claimRules";
import { defineCallable } from "../lib/callable";
import { db, FieldValue } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { ADMINS_RECIPIENT, getUserTx, notifyEmailsCol, requestRef, requireAccountId, userRef } from "./model";
import { checkRevoke, commitRevoke, disableRetiredLogin, readProcessableFinanceIdsTx, readRoleCounters } from "./revoke";
import { prepareReleaseAllAliasesTx } from "./addressReservations";
/** 9.6/9.14.3: sensitive account actions need a sign-in within 5 minutes (same value as registration.ts). */
const REAUTH_SECONDS = 300;

const reasonSchema = z.string().max(200);
const requireReason = (r: string) => {
  if (!isValidReason(r)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  return r.trim();
};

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
    const finance = u.accountType === "finance" ? await readProcessableFinanceIdsTx(tx) : undefined;
    if (u.status === "closed") precondition("account_closed");
    if (u.status === "resetting") precondition("already_resetting", "이미 격리되었거나 초기화 중입니다.");
    const alias = await prepareReleaseAllAliasesTx(tx, id, u);
    const chk = checkRevoke(u, c, "quarantine", s ? s.accountId : null, finance);
    const retireDevices = await readRetireDevicesTx(tx, u.authUid);
    const { retiredUid } = commitRevoke(tx, u, c, {
      newStatus: "resetting",
      extra: { resettingFor: "quarantine" },
      audit: { action: "account.quarantine", actor, reason, details: { previousStatus: u.status } },
    }, retireDevices);
    // 9.14.7: personal-email login ends with the quarantine (aliases released by exact reservationId).
    alias.apply();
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
      const finance = u.accountType === "finance" ? await readProcessableFinanceIdsTx(tx) : undefined;
      if (u.accountType !== "finance" && u.accountType !== "admin") precondition("cannot_suspend_position", "부장·위원장 계정은 정지하지 않습니다. 초기화를 쓰세요.");
      if (!["active", "unregistered", "pending_approval"].includes(u.status)) precondition("invalid_status", "지금 상태에서는 정지할 수 없습니다.");
      const alias = await prepareReleaseAllAliasesTx(tx, id, u);
      checkRevoke(u, c, "suspend", s.accountId, finance);
      const retireDevices = await readRetireDevicesTx(tx, u.authUid);
      alias.apply();
      for (const r of reqs.docs) {
        if (["pending", "approved"].includes(r.get("status"))) tx.update(requestRef(r.id), { status: "superseded", updatedAt: FieldValue.serverTimestamp() });
      }
      return commitRevoke(tx, u, c, {
        newStatus: "disabled",
        extra: { registrationRequestNo: (u.registrationRequestNo ?? 0) + 1, resettingFor: null },
        audit: { action: "account.suspend", actor: { accountId: s.accountId, authUid: s.uid }, reason, details: { previousStatus: u.status } },
      }, retireDevices).retiredUid;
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
      if (emails.empty) precondition("no_verified_email", "확인된 알림 이메일이 없습니다. 계정을 초기화해 새로 등록해 주세요.");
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
