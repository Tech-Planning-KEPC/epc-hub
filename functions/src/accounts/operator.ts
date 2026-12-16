// 9.1 첫 관리자 설치 and 9.12 운영자 복구 (유일 관리자). Run only from scripts/ by an operator with project
// owner rights (never callable). The one-time link is printed to the operator's terminal; only its hash is stored.
import { readRetireDevicesTx } from "./remember";
import { PATHS } from "../shared/urls";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { writeAudit } from "../lib/audit";
import { randomId, sha256Hex } from "../lib/links";
import { newAccountDoc } from "./contract";
import { adminsRef, epochOf, getUserTx, operatorRecoveryRef, userRef } from "./model";
import { commitRevoke, disableRetiredLogin, readRoleCounters } from "./revoke";
import { defaultLoginId, loginIdRef, newLoginFields, normalizeLoginId, readReservationTx, reservationDoc, reservationFreeFor } from "./loginIds";

export const OPERATOR_LINK_HOURS = 24;

export interface OperatorLink {
  link: string;
  token: string;
  recordId: string;
  accountId: string;
  /** The admin's login id (full address) to type on the login screen. */
  loginId: string;
  expiresAt: Date;
}

function makeLink(baseUrl: string, recordId: string, secret: string) {
  const token = `op.${recordId}.${secret}`;
  return { token, link: `${baseUrl.replace(/\/$/, "")}${PATHS.registerComplete}#t=${encodeURIComponent(token)}` };
}

function recordDoc(kind: "bootstrap" | "recover", accountId: string, holderRound: number, epoch: number, operator: string, reason: string, linkHash: string) {
  return {
    kind,
    accountId,
    holderRound,
    epoch,
    operator,
    reason,
    linkHash,
    expiresAt: Timestamp.fromMillis(Date.now() + OPERATOR_LINK_HOURS * 3600_000),
    used: false,
    superseded: false,
    createdAt: FieldValue.serverTimestamp(),
  };
}

async function activeAdminsTx(tx: FirebaseFirestore.Transaction) {
  const [s, q] = await Promise.all([
    tx.get(adminsRef()),
    tx.get(db.collection("users").where("accountType", "==", "admin").where("status", "==", "active")),
  ]);
  const listed = Array.isArray(s.get("active")) ? (s.get("active") as string[]) : [];
  return [...new Set([...listed, ...q.docs.map((d) => d.id)])];
}

/**
 * Create the first admin account `admin` as pending_approval with a one-time registration link (9.1).
 * Refused when any active admin exists. Re-running before the link is used replaces the link.
 */
export async function bootstrapAdmin(opts: { operator: string; baseUrl: string; holderName?: string; accountId?: string }): Promise<OperatorLink> {
  const accountId = opts.accountId ?? "admin";
  const recordId = db.collection("operatorRecoveries").doc().id;
  const secret = randomId(32);
  const { link, token } = makeLink(opts.baseUrl, recordId, secret);
  let loginIdOut = "";
  await db.runTransaction(async (tx) => {
    const admins = await activeAdminsTx(tx);
    const u = await getUserTx(tx, accountId);
    // 9.13: the account and its login id reservation are made in ONE transaction; a rerun checks they still match.
    const loginId = (u?.loginId && normalizeLoginId(u.loginId)) || defaultLoginId(accountId);
    const res = await readReservationTx(tx, loginId);
    if (admins.length > 0) throw new Error("An active admin already exists. Use recover-admin if the only admin lost access.");
    if (u && !(u.status === "pending_approval" && u.operatorRecoveryId)) {
      throw new Error(`users/${accountId} already exists (status ${u.status}); bootstrap only creates a new admin.`);
    }
    if (!reservationFreeFor(res, accountId)) throw new Error(`login id ${loginId} is already used by account ${res.holder?.accountId}.`);
    loginIdOut = loginId;
    if (!(res.reservation?.accountId === accountId && res.reservation.loginId === loginId)) tx.set(loginIdRef(loginId), reservationDoc(accountId, loginId));
    if (u?.operatorRecoveryId) tx.update(operatorRecoveryRef(u.operatorRecoveryId), { superseded: true });
    const holderRound = u?.holderRound ?? 1;
    const epoch = u ? epochOf(u) : 0;
    if (!u) {
      tx.create(userRef(accountId), {
        ...newAccountDoc({ accountId, accountType: "admin", scopeCode: null, label: "관리자" }, "operator"),
        status: "pending_approval",
        holderName: opts.holderName ?? null,
        operatorRecoveryId: recordId,
      });
    } else {
      tx.update(userRef(accountId), {
        operatorRecoveryId: recordId,
        ...(opts.holderName ? { holderName: opts.holderName } : {}),
        ...(u.loginId ? {} : loginFieldsFor(accountId, loginId)),
      });
    }
    tx.create(operatorRecoveryRef(recordId), recordDoc("bootstrap", accountId, holderRound, epoch, opts.operator, "first admin install", sha256Hex(secret)));
    writeAudit(tx, { action: "operator.bootstrap_admin", actor: "operator", target: `users/${accountId}`, details: { operator: opts.operator, recordId } });
  });
  return { link, token, recordId, accountId, loginId: loginIdOut, expiresAt: new Date(Date.now() + OPERATOR_LINK_HOURS * 3600_000) };
}

/** Login id fields for an old account that has none (only the default; never overwrites an existing id). */
function loginFieldsFor(accountId: string, loginId: string) {
  const f = newLoginFields(accountId);
  return { loginId, loginIdVersion: f.loginIdVersion, loginIdKind: f.loginIdKind, mailboxHandover: null, currentLoginEmailCheckId: null };
}

/**
 * 9.12 운영자 복구: only when NO other admin is active. One transaction: epoch +1, login retired, status
 * pending_approval, recovery record (link hash, 24h). The last-admin guard is intentionally not applied here.
 */
export async function recoverAdmin(opts: { operator: string; baseUrl: string; accountId: string; reason: string }): Promise<OperatorLink> {
  if (!opts.reason || opts.reason.trim().length < 5) throw new Error("--reason (5+ chars) is required");
  const recordId = db.collection("operatorRecoveries").doc().id;
  const secret = randomId(32);
  const { link, token } = makeLink(opts.baseUrl, recordId, secret);
  let loginIdOut = "";
  const retiredUid = await db.runTransaction(async (tx) => {
    const admins = await activeAdminsTx(tx);
    const u = await getUserTx(tx, opts.accountId);
    const c = await readRoleCounters(tx);
    // 9.13: keep the admin's CURRENT login id (never revert an id an admin changed); restore a missing
    // reservation; only an old account without any id gets the default.
    const loginId = (u?.loginId && normalizeLoginId(u.loginId)) || defaultLoginId(opts.accountId);
    const res = await readReservationTx(tx, loginId);
    if (!u || u.accountType !== "admin") throw new Error(`users/${opts.accountId} is not an admin account`);
    if (u.status === "closed") throw new Error("account is closed");
    if (admins.some((id) => id !== u.accountId)) throw new Error("Another admin is active; that admin should use the normal reset flow (9.7).");
    if (!reservationFreeFor(res, u.accountId)) throw new Error(`login id ${loginId} is already used by account ${res.holder?.accountId}; fix the conflict first.`);
    loginIdOut = loginId;
    const retireDevices = await readRetireDevicesTx(tx, u.authUid);
    if (!(res.reservation?.accountId === u.accountId && res.reservation.loginId === loginId)) tx.set(loginIdRef(loginId), reservationDoc(u.accountId, loginId));
    if (u.operatorRecoveryId) tx.update(operatorRecoveryRef(u.operatorRecoveryId), { superseded: true });
    const { retiredUid } = commitRevoke(tx, u, c, {
      newStatus: "pending_approval",
      extra: { operatorRecoveryId: recordId, resettingFor: null, ...(u.loginId ? {} : loginFieldsFor(u.accountId, loginId)) },
      audit: { action: "operator.recover_admin", actor: "operator", reason: opts.reason.trim(), details: { operator: opts.operator, recordId } },
    }, retireDevices);
    tx.create(operatorRecoveryRef(recordId), recordDoc("recover", u.accountId, u.holderRound, epochOf(u) + 1, opts.operator, opts.reason.trim(), sha256Hex(secret)));
    return retiredUid;
  });
  await disableRetiredLogin(retiredUid);
  return { link, token, recordId, accountId: opts.accountId, loginId: loginIdOut, expiresAt: new Date(Date.now() + OPERATOR_LINK_HOURS * 3600_000) };
}
