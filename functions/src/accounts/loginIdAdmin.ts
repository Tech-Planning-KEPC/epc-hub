// 9.13 로그인 아이디 변경 (관리자) and 9.2 메일함 인계 확인. Admin only (TOTP via requireStaff), recent re-auth.
// One transaction per account (bulk: one per row, results per row). The change swaps the loginIds reservation,
// bumps loginIdVersion and, in the same transaction, voids every proof bound to the old address.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { isValidReason } from "../shared/claimRules";
import type { MailRecipient } from "../shared/types";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { actorOf, recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { ADMINS_RECIPIENT, accountRecipient, getUserTx, notifyEmailsCol, opRef, operatorRecoveryRef, requestRef, requireAccountId, userRef, type CredentialOpDoc, type MailboxHandover, type RegistrationRequestDoc, type UserDoc } from "./model";
import { REAUTH_SECONDS } from "./registration";
import { prepareReleaseAliasTx, type ReleaseResult } from "./addressReservations";
import {
  handoverValid,
  isTemporaryLoginId,
  kindFor,
  loginIdRef,
  normalizeLoginId,
  readReservationTx,
  reservationDoc,
  reservationFreeFor,
  voidLoginProofs,
} from "./loginIds";

export type HandoverKind = MailboxHandover["kind"];
const handoverKind = z.enum(["org_mailbox", "personal"]);

const requireReason = (r: string) => {
  if (!isValidReason(r)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  return r.trim();
};

function requireLoginId(raw: string): string {
  const id = normalizeLoginId(raw);
  if (!id) invalid("invalid_login_id", "로그인 아이디는 메일 주소 형식이어야 합니다.");
  return id;
}

// ---------- shared reads / writes ----------

interface ChangeReads {
  u: UserDoc;
  target: Awaited<ReturnType<typeof readReservationTx>>;
  oldReservationMine: boolean;
  op: CredentialOpDoc | null;
  operatorRecord: Record<string, any> | null;
  requests: { id: string; r: RegistrationRequestDoc }[];
  emails: FirebaseFirestore.QueryDocumentSnapshot[];
  approver: UserDoc | null;
  /** Release of the pending personal-email reservation of the open registration (9.14.10 E, exact reservationId). */
  pendingAlias: ReleaseResult | null;
}

/** All reads of a login id change (call before any write). */
async function readChangeTx(tx: Transaction, accountId: string, newId: string): Promise<ChangeReads> {
  const u = await getUserTx(tx, accountId);
  if (!u) notFound("account_not_found");
  const target = await readReservationTx(tx, newId);
  const oldRes = u.loginId ? (await tx.get(loginIdRef(u.loginId))).data() : undefined;
  const op = u.credentialControl?.opId ? (((await tx.get(opRef(u.credentialControl.opId))).data() as CredentialOpDoc | undefined) ?? null) : null;
  const operatorRecord = u.operatorRecoveryId ? ((await tx.get(operatorRecoveryRef(u.operatorRecoveryId))).data() ?? null) : null;
  const reqSnap = await tx.get(db.collection("registrationRequests").where("accountId", "==", accountId));
  const requests = reqSnap.docs.map((d) => ({ id: d.id, r: d.data() as RegistrationRequestDoc }));
  const emails = (await tx.get(notifyEmailsCol(accountId))).docs;
  const openInitial = requests.find((x) => x.r.kind === "registration" && x.r.source === "initial" && (x.r.status === "pending" || x.r.status === "approved"));
  const approver = openInitial?.r.approverAccountId ? await getUserTx(tx, openInitial.r.approverAccountId) : null;
  const pa = u.pendingLoginAlias;
  const pendingAlias = openInitial && pa ? await prepareReleaseAliasTx(tx, { accountId, keyHash: pa.keyHash, reservationId: pa.reservationId }) : null;
  return { u, target, oldReservationMine: !!oldRes && oldRes.accountId === accountId && oldRes.loginId === u.loginId, op, operatorRecord, requests, emails, approver, pendingAlias };
}

/** Refusals of 9.13 (resetting, credential op, operator link / bootstrap, reactivation in progress, taken id). */
function checkChange(x: ChangeReads, newId: string) {
  const u = x.u;
  if (u.status === "closed") precondition("account_closed", "종료된 계정입니다.");
  if (u.status === "resetting") precondition("account_resetting", "리셋 중인 계정입니다. 리셋을 마친 뒤 바꿔 주세요.");
  const nowMs = Date.now();
  if (x.op && x.op.status === "open" && x.op.expiresAt.toMillis() > nowMs) {
    precondition("credential_op_in_progress", "비밀번호 설정 작업이 진행 중입니다. 끝난 뒤 다시 해 주세요.");
  }
  const o = x.operatorRecord;
  if (u.status === "pending_approval" && u.operatorRecoveryId) precondition("operator_link_active", "첫 관리자 설치·운영자 복구가 진행 중입니다.");
  if (o && !o.used && !o.superseded && (o.expiresAt?.toMillis?.() ?? 0) > nowMs) precondition("operator_link_active", "첫 관리자 설치·운영자 복구가 진행 중입니다.");
  if (x.requests.some((q) => q.r.kind === "registration" && q.r.source !== "initial" && (q.r.status === "pending" || q.r.status === "approved"))) {
    precondition("reactivation_in_progress", "정지 해제 등록이 진행 중입니다. 끝난 뒤 다시 해 주세요.");
  }
  if (!reservationFreeFor(x.target, u.accountId)) precondition("login_id_taken", "다른 계정이 쓰는 로그인 아이디입니다.");
  void newId;
}

/** Handover record for the account's CURRENT (or about to be written) values. */
function handoverDoc(u: Pick<UserDoc, "holderRound">, loginId: string, loginIdVersion: number, kind: HandoverKind, by: MailboxHandover["confirmedBy"]): MailboxHandover {
  return { holderRound: u.holderRound, loginIdVersion, loginId, kind, confirmedBy: by, confirmedAt: Timestamp.now() };
}

/** Writes of a login id change. Returns what happened for the result/audit. */
function commitChange(tx: Transaction, s: StaffSession, me: UserDoc, x: ChangeReads, newId: string, reason: string, handover: HandoverKind | null) {
  const u = x.u;
  const oldId = u.loginId ?? null;
  const version = (u.loginIdVersion ?? 0) + 1;
  const at = FieldValue.serverTimestamp();
  const by = actorOf(s, me);
  const userUpdate: Record<string, unknown> = {
    loginId: newId,
    loginIdVersion: version,
    loginIdKind: kindFor(newId),
    mailboxHandover: handover ? handoverDoc(u, newId, version, handover, by) : null,
    loginMailRemovedVersion: null,
    ...voidLoginProofs(tx, u),
  };
  // Reservation swap (two-way): new one in, old one out (only if it is ours).
  tx.set(loginIdRef(newId), reservationDoc(u.accountId, newId));
  if (oldId && x.oldReservationMine) tx.delete(loginIdRef(oldId));

  // Only a NORMAL registration built on the old login mail proof is cancelled (pending, or approved with the
  // completion link not used yet). Operator / reactivation cases were refused in checkChange.
  let cancelledRequest: string | null = null;
  const open = x.requests.find((q) => q.r.kind === "registration" && q.r.source === "initial" && (q.r.status === "pending" || q.r.status === "approved"));
  if (open && (open.r.loginIdVersion == null || open.r.loginIdVersion === (u.loginIdVersion ?? 0))) {
    cancelledRequest = open.id;
    tx.update(requestRef(open.id), { status: "superseded", cancelCause: "login_id_changed", updatedAt: at });
    if (u.status === "pending_approval" && u.registrationRequestNo === open.r.requestNo) {
      Object.assign(userUpdate, {
        status: "unregistered",
        registrationRequestNo: (u.registrationRequestNo ?? 0) + 1,
        holderName: null,
        holderPhone: null,
        holderMemberNo: null,
        currentRegistrationRequestId: null,
      });
      // The personal email reserved by the request is free again (exact reservationId only).
      x.pendingAlias?.apply();
    }
    // Tell the applicant at the personal addresses they verified (never the old login mail); the approver always.
    const personal = (open.r.applicant?.emails ?? []).filter((e) => e !== (open.r.applicant?.loginEmail ?? oldId));
    for (const email of personal) {
      enqueueMail(tx, { type: "registration_cancelled", to: [{ kind: "address", email }], data: { accountId: u.accountId, label: u.label, cause: "login_id_changed", audience: "applicant" } });
    }
    const approverTo: MailRecipient[] =
      open.r.approverType === "chair" && x.approver && x.approver.status === "active" ? [accountRecipient(x.approver)] : [ADMINS_RECIPIENT];
    enqueueMail(tx, { type: "registration_cancelled", to: approverTo, data: { accountId: u.accountId, label: u.label, cause: "login_id_changed", audience: "approver" } });
  }

  // The "login mail" entry goes (a pre-existing personal entry keeps living without the mark).
  const removedEntries: string[] = [];
  for (const e of x.emails) {
    if (e.get("loginMail") !== true) continue;
    if (e.get("alsoPersonal") === true) tx.update(e.ref, { loginMail: false, alsoPersonal: false });
    else {
      tx.delete(e.ref);
      removedEntries.push(e.id);
    }
  }
  // Reset links issued to the old login mail die (send-time check and switch both see `superseded`).
  const voidedResets: string[] = [];
  for (const q of x.requests) {
    if (q.r.kind !== "password_reset" || (q.r.status !== "approved" && q.r.status !== "pending")) continue;
    const d = q.r.delivery;
    if (q.r.status === "approved" && d?.kind === "email" && ((d.emailId && removedEntries.includes(d.emailId)) || (oldId && d.email === oldId))) {
      tx.update(requestRef(q.id), { status: "superseded", updatedAt: at });
      voidedResets.push(q.id);
    }
  }
  tx.update(userRef(u.accountId), userUpdate);
  writeAudit(tx, {
    action: "account.login_id_change",
    actor: { accountId: s.accountId, authUid: s.uid },
    target: `users/${u.accountId}`,
    reason,
    details: { from: oldId, to: newId, loginIdVersion: version, cancelledRequest, voidedResets, removedLoginMailEntries: removedEntries.length, handover },
  });
  if (handover) {
    writeAudit(tx, {
      action: "account.mailbox_handover",
      actor: { accountId: s.accountId, authUid: s.uid },
      target: `users/${u.accountId}`,
      details: { loginId: newId, loginIdVersion: version, holderRound: u.holderRound, kind: handover },
    });
  }
  return { loginIdVersion: version, cancelledRequest };
}

export type ChangeRowResult =
  | { accountId: string; result: "changed"; loginId: string; loginIdVersion: number; cancelledRequest: string | null; handover: "confirmed" | null }
  | { accountId: string; result: "unchanged"; loginId: string; loginIdVersion: number; handover: "confirmed" | "already" | null }
  | { accountId: string; result: "error"; reason: string; loginId?: string };

/** One account, one transaction. `handover` (bulk CSV column) is recorded on the version AFTER the change. */
export async function changeLoginIdOne(s: StaffSession, accountId: string, newId: string, reason: string, handover: HandoverKind | null = null): Promise<ChangeRowResult> {
  return db.runTransaction(async (tx) => {
    const me = (await recheckStaffInTx(tx, s)) as UserDoc;
    const x = await readChangeTx(tx, accountId, newId);
    const u = x.u;
    if (u.loginId === newId) {
      // Re-running the same CSV: no change. A handover column still records the handover on the current version.
      if (!handover) return { accountId, result: "unchanged" as const, loginId: newId, loginIdVersion: u.loginIdVersion ?? 0, handover: null };
      if (handoverValid(u) && u.mailboxHandover?.kind === handover) {
        return { accountId, result: "unchanged" as const, loginId: newId, loginIdVersion: u.loginIdVersion ?? 0, handover: "already" as const };
      }
      assertHandoverAllowed(u);
      writeHandover(tx, s, me, u, handover);
      return { accountId, result: "unchanged" as const, loginId: newId, loginIdVersion: u.loginIdVersion ?? 0, handover: "confirmed" as const };
    }
    checkChange(x, newId);
    if (handover && kindFor(newId) === "temporary") precondition("login_id_temporary", "임시 로그인 아이디에는 인계 확인을 할 수 없습니다.");
    const r = commitChange(tx, s, me, x, newId, reason, handover);
    return { accountId, result: "changed" as const, loginId: newId, loginIdVersion: r.loginIdVersion, cancelledRequest: r.cancelledRequest, handover: handover ? ("confirmed" as const) : null };
  });
}

export const adminChangeLoginIdDef = defineCallable(
  { schema: z.object({ accountId: z.string().max(100), newLoginId: z.string().max(300), reason: z.string().max(200) }) },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    const newId = requireLoginId(data.newLoginId);
    const reason = requireReason(data.reason);
    const r = await changeLoginIdOne(s, id, newId, reason);
    if (r.result === "error") precondition(r.reason);
    return r;
  },
);

const MAX_BULK_ROWS = 200;

export const adminBulkChangeLoginIdsDef = defineCallable(
  {
    schema: z.object({
      rows: z
        .array(z.object({ accountId: z.string().max(100), newLoginId: z.string().max(300), handover: handoverKind.nullable().optional() }))
        .min(1)
        .max(MAX_BULK_ROWS),
      reason: z.string().max(200),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const reason = requireReason(data.reason);
    // Pre-scan: duplicates in the file and swaps (A takes B's id while B takes A's) are refused per row.
    const parsed = data.rows.map((row) => ({ row, accountId: requireAccountIdSafe(row.accountId), newId: normalizeLoginId(row.newLoginId) }));
    const byNew = new Map<string, number>();
    const byAcc = new Map<string, number>();
    for (const p of parsed) {
      if (p.newId) byNew.set(p.newId, (byNew.get(p.newId) ?? 0) + 1);
      if (p.accountId) byAcc.set(p.accountId, (byAcc.get(p.accountId) ?? 0) + 1);
    }
    const current = new Map<string, string | null>();
    const ids = [...new Set(parsed.map((p) => p.accountId).filter((x): x is string => !!x))];
    for (let i = 0; i < ids.length; i += 100) {
      const snaps = await db.getAll(...ids.slice(i, i + 100).map((id) => userRef(id)));
      for (const sn of snaps) current.set(sn.id, (sn.get("loginId") as string | undefined) ?? null);
    }
    const ownerOfCurrent = new Map<string, string>();
    for (const [acc, lid] of current) if (lid) ownerOfCurrent.set(lid, acc);
    const results: ChangeRowResult[] = [];
    for (const p of parsed) {
      const accountId = p.accountId ?? String(p.row.accountId);
      if (!p.accountId) {
        results.push({ accountId, result: "error", reason: "invalid_account_id" });
        continue;
      }
      if (!p.newId) {
        results.push({ accountId, result: "error", reason: "invalid_login_id", loginId: p.row.newLoginId });
        continue;
      }
      if ((byAcc.get(p.accountId) ?? 0) > 1 || (byNew.get(p.newId) ?? 0) > 1) {
        results.push({ accountId, result: "error", reason: "duplicate_row", loginId: p.newId });
        continue;
      }
      const other = ownerOfCurrent.get(p.newId);
      if (other && other !== p.accountId) {
        const partner = parsed.find((q) => q.accountId === other);
        if (partner?.newId && partner.newId === current.get(p.accountId)) {
          results.push({ accountId, result: "error", reason: "login_id_swap", loginId: p.newId });
          continue;
        }
      }
      try {
        results.push(await changeLoginIdOne(s, p.accountId, p.newId, reason, p.row.handover ?? null));
      } catch (e) {
        const r = (e as { details?: { reason?: string } }).details?.reason ?? "error";
        results.push({ accountId, result: "error", reason: r, loginId: p.newId });
      }
    }
    return { results };
  },
);

function requireAccountIdSafe(raw: string): string | null {
  try {
    return requireAccountId(raw);
  } catch {
    return null;
  }
}

// ---------- 메일함 인계 확인 (9.2) ----------

function assertHandoverAllowed(u: UserDoc) {
  if (u.status === "closed" || u.status === "resetting") precondition("invalid_status", "지금 상태에서는 할 수 없습니다.");
  if (!u.loginId || isTemporaryLoginId(u)) precondition("login_id_temporary", "임시 로그인 아이디에는 인계 확인을 할 수 없습니다. 먼저 실제 주소로 바꿔 주세요.");
}

function writeHandover(tx: Transaction, s: StaffSession, me: UserDoc, u: UserDoc, kind: HandoverKind) {
  const h = handoverDoc(u, u.loginId!, u.loginIdVersion ?? 0, kind, actorOf(s, me));
  tx.update(userRef(u.accountId), { mailboxHandover: h });
  writeAudit(tx, {
    action: "account.mailbox_handover",
    actor: { accountId: s.accountId, authUid: s.uid },
    target: `users/${u.accountId}`,
    details: { loginId: h.loginId, loginIdVersion: h.loginIdVersion, holderRound: h.holderRound, kind },
  });
}

export const adminConfirmMailboxHandoverDef = defineCallable(
  {
    schema: z.object({
      accountId: z.string().max(100),
      /** The login id and version the admin SAW on screen; refused if they changed meanwhile. */
      loginId: z.string().max(300),
      loginIdVersion: z.number().int().min(0),
      kind: handoverKind,
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin"], recentAuthSeconds: REAUTH_SECONDS });
    const id = requireAccountId(data.accountId);
    const shown = requireLoginId(data.loginId);
    await db.runTransaction(async (tx) => {
      const me = (await recheckStaffInTx(tx, s)) as UserDoc;
      const u = await getUserTx(tx, id);
      if (!u) notFound("account_not_found");
      if (u.loginId !== shown || (u.loginIdVersion ?? 0) !== data.loginIdVersion) {
        precondition("login_id_changed", "그사이 로그인 아이디가 바뀌었습니다. 화면을 새로 고친 뒤 다시 확인해 주세요.");
      }
      assertHandoverAllowed(u);
      writeHandover(tx, s, me, u, data.kind);
    });
    return { confirmed: true };
  },
);
