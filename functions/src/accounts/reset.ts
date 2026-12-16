// 9.14.3 계정 초기화 (Q61) with 9.14.10 C (전이 순서와 남은 업무) and D (위원장 한도와 개인정보 정리).
//
// resetAccounts(accountIds ≤ 50, reason ≥ 5, requestId): admin = any account, chair = dept leader accounts of the own
// committee. Every account is processed on its own and gets an outcome (reset / skipped / failed).
//
// Per account (9.4 three steps, 9.12 common transition):
//   1. one transaction: permission + exceptions + reauth recheck, chair limit, epoch +1, login link cut and the login
//      retired, every login alias reservation released, status `resetting`, finance/admin counters (commitRevoke).
//      An op record accountResetOps/{accountId}_{requestKey} is created; users.resetOpId points at it.
//   2. Auth user disabled (re-runnable).
//   3. one transaction: holder data wiped (name, phone, member no, notify emails, alias, open registration and password
//      reset requests and links, code-check records, recovery addresses, closed release requests), holder round
//      records reduced to round/start/end/resetBy, holderRound +1, registrationRequestNo +1, status `unregistered`.
//      "알림 수신 종료" mail to the previous addresses (addresses scrubbed later, mail/scrub.ts). Audit without names.
//   The same requestId resumes a half-finished account and returns "reset" for a finished one.
//
// Assigned claims stay as they are (status, assignee, openAssignments unchanged; 9.4 open-work refusal removed).
import { readRetireDevicesTx } from "./remember";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import type { AuthAccount, MailRecipient } from "../shared/types";
import { pacificDate } from "../shared/time";
import { isValidReason } from "../shared/claimRules";
import { defineCallable } from "../lib/callable";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { invalid, precondition } from "../lib/errors";
import { recheckStaffInTx, requireStaff, type StaffSession } from "../lib/session";
import { enqueueMail } from "../lib/mailEvents";
import { writeAudit } from "../lib/audit";
import { addressScrubMark, SCRUBBED_ADDRESS, TERMINAL_JOB_STATUSES } from "../mail/scrub";
import { ADMINS_RECIPIENT, accountRecipient, authAccountRef, committeeOfScope, getUserTx, notifyEmailsCol, requestRef, requireAccountId, userRef, type UserDoc } from "./model";
import { checkRevoke, commitRevoke, disableRetiredLogin, disableRetiredLoginsOf, readProcessableFinanceIdsTx, readRoleCounters } from "./revoke";
import { prepareReleaseAllAliasesTx } from "./addressReservations";
import { isProcessable } from "./processable";
import { revokeHolderSignaturesTx } from "../signatures/lifecycle";
import { cancelUncommittedSignatureDeletion, confirmSignatureDeletion, prepareSignatureDeletion, signatureDeletion, type SignatureDeletion } from "../signatures/ledger";
/** 9.6/9.14.3: sensitive account actions need a sign-in within 5 minutes (same value as registration.ts). */
const REAUTH_SECONDS = 300;

export const RESET_MAX_ACCOUNTS = 50;
/** 9.14.10 D: a chair may reset at most this many accounts per request and per committee per Pacific day. */
export const CHAIR_RESET_LIMIT = 5;

export type ResetSource = "manual" | "release_request";

export interface ResetResult {
  accountId: string;
  outcome: "reset" | "skipped" | "failed";
  reason?: string;
  openAssignments?: number;
}

export interface ResetInput {
  accountIds: string[];
  reason: string;
  requestId: string;
  source?: ResetSource;
}

/** accountResetOps/{id}: one reset of one account by one request (resume key). Server-only. */
interface ResetOpDoc {
  accountId: string;
  requestId: string;
  source: ResetSource;
  actor: { accountId: string; authUid: string; accountType: string };
  reason: string;
  status: "started" | "done";
  holderRound: number;
  signatureDeletionKey?: string;
  /** Previous login alias address, kept only until step 3 sends the "알림 수신 종료" mail. */
  aliasEmail: string | null;
  lastFinance: boolean;
  openAssignments?: number;
  createdAt: unknown;
  doneAt?: unknown;
}

/** users fields owned by this module (not in the shared UserDoc type): the reset op in progress. */
type ResetUser = UserDoc & { resetOpId?: string | null };
const asResetUser = (u: UserDoc | null) => u as ResetUser | null;

const resetOpRef = (id: string) => db.doc(`accountResetOps/${id}`);
const requestKey = (requestId: string) => createHash("sha256").update(requestId).digest("hex").slice(0, 24);
export const resetOpIdOf = (accountId: string, requestId: string) => `${accountId}_${requestKey(requestId)}`;
/** chairResetDaily/{committee}_{YYYY-MM-DD}: accounts reset by chairs of that committee that Pacific day (9.14.10 D). */
export const chairResetDailyRef = (committeeCode: string, date: string) => db.doc(`chairResetDaily/${committeeCode}_${date}`);

/** Collections holding code checks / recovery addresses of an account (`accountId` field). Deleted by step 3. */
const CODE_CHECK_COLLECTIONS = ["registrationEmailChecks", "loginEmailChecks", "initialLoginChallenges", "recoveryDeliveries", "selfResets"] as const;
/** Release requests (9.14.9) about the account; closed ones lose the applicant's personal fields. */
const RELEASE_REQUEST_FIELDS = ["targetAccountId", "accountId"] as const;
const OPEN_RELEASE_STATUSES = new Set(["open", "pending"]);
const RELEASE_PERSONAL_FIELDS = ["applicant", "name", "holderName", "memberNo", "holderMemberNo", "phone", "holderPhone", "email", "personalEmail"];

class Skip extends Error {
  constructor(readonly outcome: "skipped" | "failed", readonly why: string) {
    super(why);
  }
}
const skip = (why: string): never => {
  throw new Skip("skipped", why);
};
const failWith = (why: string): never => {
  throw new Skip("failed", why);
};

const reauthFresh = (s: StaffSession) => Date.now() / 1000 - s.authTime <= REAUTH_SECONDS;

/** Departments whose (still routing) redirect points at the account. Transaction read. */
async function isRedirectTargetTx(tx: Transaction, accountId: string): Promise<boolean> {
  const snap = await tx.get(db.collection("departments").where("redirect.toId", "==", accountId));
  const now = Date.now();
  return snap.docs.some((d) => {
    const endsAt = (d.get("redirect.endsAt") as Timestamp | null | undefined)?.toMillis?.();
    return !(typeof endsAt === "number" && endsAt <= now);
  });
}

type Step1 =
  | { kind: "done"; openAssignments: number }
  | { kind: "go"; opId: string; retiredUid: string | null }
  | { kind: "prepare"; opId: string; holderRound: number };

/** Step 1 (one transaction). Throws Skip for per-account outcomes. */
async function step1(s: StaffSession, id: string, input: Required<ResetInput>, deletion?: SignatureDeletion): Promise<Step1> {
  const opId = resetOpIdOf(id, input.requestId);
  const today = pacificDate(new Date());
  return db.runTransaction(async (tx) => {
    // ---- reads ----
    const actor = (await recheckStaffInTx(tx, s)) as UserDoc;
    const u = asResetUser(await getUserTx(tx, id));
    const op = (await tx.get(resetOpRef(opId))).data() as ResetOpDoc | undefined;
    if (op?.status === "done") return { kind: "done" as const, openAssignments: op.openAssignments ?? 0 };
    if (!reauthFresh(s)) failWith("reauth_required");
    if (!u) return failWith("account_not_found");
    const isAdmin = s.accountType === "admin";
    const chairCommittee = s.accountType === "chair" ? actor.scopeCode : null;
    if (!isAdmin) {
      if (s.accountType !== "chair" || !chairCommittee) failWith("forbidden");
      if (u.accountType !== "dept" || committeeOfScope(u.scopeCode) !== chairCommittee) failWith("forbidden");
    }
    // Resume a reset that stopped after step 1 (same request, or any reset op for an admin).
    // (A reset left `resetting` by the pre-1.19 code has no resetOpId: an admin starts a new op below.)
    if (u.status === "resetting" && u.resettingFor === "reset" && (u.resetOpId || !isAdmin)) {
      const curOp = u.resetOpId ? ((await tx.get(resetOpRef(u.resetOpId))).data() as ResetOpDoc | undefined) : undefined;
      if (u.resetOpId && curOp && curOp.status === "started" && (u.resetOpId === opId || isAdmin)) {
        if ((u.accountType === "dept" || u.accountType === "chair") && !curOp.signatureDeletionKey) {
          if (!deletion) return { kind: "prepare", opId: u.resetOpId, holderRound: u.holderRound };
          if (deletion.holderRound !== u.holderRound || deletion.key !== signatureDeletion("holder", u.resetOpId, id, u.holderRound).key) {
            return failWith("reset_retry");
          }
          revokeHolderSignaturesTx(tx, deletion, "reset");
          tx.update(resetOpRef(u.resetOpId), { signatureDeletionKey: deletion.key });
        }
        return { kind: "go" as const, opId: u.resetOpId, retiredUid: null };
      }
      return skip("already_resetting");
    }
    if (s.accountId === id) skip("self");
    if (u.status === "closed") skip("closed");
    if (u.status === "unregistered") skip("already_unregistered");
    // A quarantined account (resetting for quarantine) can be reset by an admin (9.5); chairs leave it to admins.
    if (u.status === "resetting" && !isAdmin) skip("already_resetting");
    const c = await readRoleCounters(tx);
    if (u.accountType === "admin" && c.admins.includes(id) && c.admins.filter((x) => x !== id).length === 0) skip("last_admin");
    if (await isRedirectTargetTx(tx, id)) skip("redirect_target");
    const finance = u.accountType === "finance" ? await readProcessableFinanceIdsTx(tx) : undefined;
    const daily = chairCommittee ? await tx.get(chairResetDailyRef(chairCommittee, today)) : null;
    const counted: string[] = (daily?.get("accountIds") as string[] | undefined) ?? [];
    if (chairCommittee && !counted.includes(id) && counted.length >= CHAIR_RESET_LIMIT) failWith("chair_daily_limit");
    const alias = await prepareReleaseAllAliasesTx(tx, id, u);
    const chk = checkRevoke(u, c, "reset", s.accountId, finance);

    const tracksSignatures = u.accountType === "dept" || u.accountType === "chair";
    if (tracksSignatures && !deletion) return { kind: "prepare", opId, holderRound: u.holderRound };
    if (tracksSignatures && deletion && (deletion.holderRound !== u.holderRound ||
        deletion.key !== signatureDeletion("holder", opId, id, u.holderRound).key)) return failWith("reset_retry");

    const retireDevices = await readRetireDevicesTx(tx, u.authUid);

    // ---- writes ----
    if (tracksSignatures && deletion) revokeHolderSignaturesTx(tx, deletion, "reset");
    const actorRef = { accountId: s.accountId, authUid: s.uid };
    const { retiredUid } = commitRevoke(tx, u, c, {
      newStatus: "resetting",
      extra: { resettingFor: "reset", resetOpId: opId },
      audit: {
        action: "account.reset.start",
        actor: actorRef,
        reason: input.reason,
        details: { previousStatus: u.status, holderRound: u.holderRound, source: input.source, requestId: input.requestId },
      },
    }, retireDevices);
    alias.apply();
    const opDoc: ResetOpDoc = {
      accountId: id,
      requestId: input.requestId,
      source: input.source,
      actor: { ...actorRef, accountType: s.accountType },
      reason: input.reason,
      status: "started",
      holderRound: u.holderRound,
      ...(tracksSignatures && deletion ? { signatureDeletionKey: deletion.key } : {}),
      aliasEmail: u.loginAlias?.email ?? null,
      lastFinance: chk.lastFinance,
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.set(resetOpRef(opId), opDoc);
    if (chairCommittee && !counted.includes(id)) {
      tx.set(
        chairResetDailyRef(chairCommittee, today),
        {
          committeeCode: chairCommittee,
          date: today,
          accountIds: [...counted, id],
          deptCodes: FieldValue.arrayUnion(u.scopeCode),
          chairAccountIds: FieldValue.arrayUnion(s.accountId),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
    if (chk.lastFinanceAlarm) {
      enqueueMail(tx, { type: "last_finance_reset", to: [ADMINS_RECIPIENT, { kind: "ops" }], data: { accountId: id, openWork: c.finance.openWork } });
    }
    return { kind: "go" as const, opId, retiredUid };
  });
}

/** Step 3 (one transaction): wipe the holder data and become `unregistered`. Returns the open assignment count. */
async function step3(s: StaffSession, id: string, opId: string): Promise<number> {
  const nowMs = Date.now();
  return db.runTransaction(async (tx) => {
    // ---- reads ----
    await recheckStaffInTx(tx, s);
    const u = asResetUser(await getUserTx(tx, id));
    const op = (await tx.get(resetOpRef(opId))).data() as ResetOpDoc | undefined;
    if (op?.status === "done") return op.openAssignments ?? 0;
    if (!u || !op || u.status !== "resetting" || u.resettingFor !== "reset" || u.resetOpId !== opId) return failWith("not_resetting");
    const [emails, reqs, holders, ...codeChecks] = await Promise.all([
      tx.get(notifyEmailsCol(id)),
      tx.get(db.collection("registrationRequests").where("accountId", "==", id)),
      tx.get(db.collection(`users/${id}/holders`)),
      ...CODE_CHECK_COLLECTIONS.map((col) => tx.get(db.collection(col).where("accountId", "==", id))),
    ]);
    const releaseSnaps = await Promise.all(RELEASE_REQUEST_FIELDS.map((f) => tx.get(db.collection("releaseRequests").where(f, "==", id))));
    const selfResetPtr = await tx.get(db.doc(`selfResetAccounts/${id}`));
    // Committee chair (dept accounts): processable -> the chair, else admins (9.14.10 C 메일).
    let chairTo: MailRecipient[] = [ADMINS_RECIPIENT];
    let chairId: string | null = null;
    if (u.accountType === "dept") {
      const cc = committeeOfScope(u.scopeCode);
      chairId = cc ? (((await tx.get(db.doc(`committees/${cc}`))).get("chairId") as string | null | undefined) ?? null) : null;
      const chair = chairId ? await getUserTx(tx, chairId) : null;
      const chairLogin = chair?.authUid ? (((await tx.get(authAccountRef(chair.authUid))).data() as AuthAccount | undefined) ?? null) : null;
      if (chair && isProcessable(chair, chairLogin)) chairTo = [accountRecipient(chair)];
    }
    const actorUser = op.actor.accountType === "chair" ? await getUserTx(tx, op.actor.accountId) : null;

    // ---- writes ----
    const at = FieldValue.serverTimestamp();
    // "알림 수신 종료" to the previous holder's verified notify emails and login alias (not the position mailbox).
    const oldAddresses = new Set<string>();
    for (const e of emails.docs) {
      const addr = String(e.get("email") ?? "");
      if (e.get("status") === "verified" && addr && addr !== u.loginId) oldAddresses.add(addr);
      tx.delete(e.ref);
    }
    if (op.aliasEmail && op.aliasEmail !== u.loginId) oldAddresses.add(op.aliasEmail);
    if (oldAddresses.size) {
      const evId = enqueueMail(tx, {
        type: "reset_notify_ended",
        to: [...oldAddresses].map((email) => ({ kind: "address" as const, email })),
        data: { accountId: id, label: u.label },
      });
      tx.update(db.doc(`mailEvents/${evId}`), addressScrubMark(nowMs));
    }
    for (const r of reqs.docs) {
      const open = ["pending", "approved"].includes(String(r.get("status")));
      tx.update(requestRef(r.id), {
        ...(open ? { status: "superseded" } : {}),
        applicant: null,
        ...(r.get("delivery") ? { delivery: null } : {}),
        personalDataRemovedAt: at,
        updatedAt: at,
      });
    }
    for (const snap of codeChecks) for (const d of snap.docs) tx.delete(d.ref);
    if (selfResetPtr.exists) tx.delete(selfResetPtr.ref);
    const seenRelease = new Set<string>();
    for (const snap of releaseSnaps) {
      for (const d of snap.docs) {
        if (seenRelease.has(d.id) || OPEN_RELEASE_STATUSES.has(String(d.get("status")))) continue;
        seenRelease.add(d.id);
        const patch: Record<string, unknown> = {};
        for (const f of RELEASE_PERSONAL_FIELDS) if (d.get(f) !== undefined) patch[f] = FieldValue.delete();
        if (Object.keys(patch).length) tx.update(d.ref, { ...patch, personalDataRemovedAt: at });
      }
    }
    // Holder round records keep only round, start, end and who reset (9.14.3 회차 기록).
    const resetBy = { accountId: op.actor.accountId, accountType: op.actor.accountType };
    const current = holders.docs.find((h) => Number(h.id) === u.holderRound);
    for (const h of holders.docs) {
      const isCurrent = h === current;
      tx.set(h.ref, {
        round: Number(h.get("round") ?? h.id),
        startedAt: h.get("startedAt") ?? h.get("activatedAt") ?? null,
        endedAt: isCurrent ? at : (h.get("endedAt") ?? null),
        resetBy: isCurrent ? resetBy : (h.get("resetBy") ?? null),
      });
    }
    if (!current) tx.set(db.doc(`users/${id}/holders/${u.holderRound}`), { round: u.holderRound, startedAt: null, endedAt: at, resetBy });
    tx.update(userRef(id), {
      status: "unregistered",
      resettingFor: null,
      resetOpId: null,
      holderRound: u.holderRound + 1,
      holderName: null,
      holderPhone: null,
      holderMemberNo: null,
      registrationRequestNo: (u.registrationRequestNo ?? 0) + 1,
      currentRegistrationRequestId: null,
      operatorRecoveryId: null,
      mailboxHandover: null,
      loginMailRemovedVersion: null,
      currentLoginEmailCheckId: null,
      loginAlias: null,
      pendingLoginAlias: null,
      // Pre-1.19 fields (9.14.4 removed them; scripts/migrate-registration-1-19.ts deletes the rest).
      currentInitialChallengeId: FieldValue.delete(),
      registrationGrantNo: FieldValue.delete(),
      initialLoginUntil: FieldValue.delete(),
      initialLoginFailures: FieldValue.delete(),
    });
    const openAssignments = Number(u.openAssignments ?? 0);
    tx.update(resetOpRef(opId), { status: "done", aliasEmail: null, openAssignments, doneAt: at });
    // 9.14.10 D: account audit entries carry ids, rounds, action and time only (no holder name).
    writeAudit(tx, {
      action: "account.reset",
      actor: { accountId: op.actor.accountId, authUid: op.actor.authUid },
      target: `users/${id}`,
      reason: op.reason,
      details: {
        previousHolderRound: u.holderRound,
        newHolderRound: u.holderRound + 1,
        removedEmails: emails.size,
        openAssignments,
        source: op.source,
        requestId: op.requestId,
      },
    });
    if (u.accountType === "dept" && op.actor.accountId !== chairId) {
      enqueueMail(tx, {
        type: "account_reset_pending_claims",
        to: chairTo,
        data: { accountId: id, label: u.label, departmentCode: u.scopeCode, openCount: openAssignments },
      });
    }
    if (op.actor.accountType === "chair") {
      enqueueMail(tx, {
        type: "chair_reset_notice",
        to: [ADMINS_RECIPIENT],
        data: { chairAccountId: op.actor.accountId, chairLabel: actorUser?.label ?? op.actor.accountId, accountId: id, label: u.label },
      });
    }
    return openAssignments;
  });
}

/**
 * 9.14.10 D: pending / failed mail jobs of the previous holder round still hold its addresses. Open jobs are cancelled
 * (they would be cancelled at send time anyway: address_no_longer_verified) and every job's address is replaced.
 * Best effort, outside the reset transactions; a job leased for sending right now is left alone.
 */
async function scrubHolderMailJobs(accountId: string, holderRound: number) {
  const snap = await db.collection("mailJobs").where("source.accountId", "==", accountId).where("source.holderRound", "==", holderRound).get();
  for (const d of snap.docs) {
    try {
      await db.runTransaction(async (tx) => {
        const cur = await tx.get(d.ref);
        const st = String(cur.get("status"));
        if (!cur.exists || st === "sending" || cur.get("address") === SCRUBBED_ADDRESS) return;
        tx.update(d.ref, {
          ...(TERMINAL_JOB_STATUSES.has(st) ? {} : { status: "cancelled", nextAttemptAt: null, lastError: "account_reset" }),
          address: SCRUBBED_ADDRESS,
          addressScrubbedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    } catch {
      // left as is; the send-time recheck cancels it
    }
  }
}

async function resetOne(s: StaffSession, id: string, input: Required<ResetInput>): Promise<ResetResult> {
  let r1 = await step1(s, id, input);
  if (r1.kind === "prepare") {
    const deletion = await prepareSignatureDeletion("holder", r1.opId, id, r1.holderRound);
    try {
      r1 = await step1(s, id, input, deletion);
    } catch (e) {
      if (e instanceof Skip) await cancelUncommittedSignatureDeletion(deletion);
      throw e;
    }
  }
  if (r1.kind === "prepare") return failWith("reset_retry");
  if (r1.kind === "done") return { accountId: id, outcome: "reset", openAssignments: r1.openAssignments };
  const op = (await resetOpRef(r1.opId).get()).data() as ResetOpDoc | undefined;
  const holderRound = op?.holderRound ?? null;
  // Step 2 protects the Auth account even while the external journal is unavailable.
  const ok = (await disableRetiredLogin(r1.retiredUid)) && (await disableRetiredLoginsOf(id));
  if (!ok) failWith("reset_incomplete");
  if (op?.signatureDeletionKey) {
    try {
      await confirmSignatureDeletion(signatureDeletion("holder", r1.opId, id, op.holderRound));
    } catch {
      // The account and its approval evidence are already unavailable. Keep the operation resumable
      // until the external marker is durable. Scheduled cleanup also retries the confirmation.
      failWith("signature_ledger_pending");
    }
  }
  const openAssignments = await step3(s, id, r1.opId);
  if (holderRound !== null) await scrubHolderMailJobs(id, holderRound);
  return { accountId: id, outcome: "reset", openAssignments };
}

const reasonOf = (e: unknown) => {
  if (e instanceof Skip) return { outcome: e.outcome, reason: e.why };
  const r = (e as { details?: { reason?: string } })?.details?.reason;
  return { outcome: "failed" as const, reason: r ?? "error" };
};

/**
 * Core of resetAccounts, also used by the release-request decision (9.14.9, source "release_request").
 * `actor` must come from requireStaff (admin or chair) with a recent reauth; the same permission checks and chair
 * limits apply for every source. Whole-request problems throw; per-account problems become outcomes.
 */
export async function resetAccountsCore(actor: StaffSession, input: ResetInput): Promise<{ results: ResetResult[] }> {
  if (actor.accountType !== "admin" && actor.accountType !== "chair") precondition("forbidden", "초기화할 권한이 없습니다.");
  if (!isValidReason(input.reason)) invalid("reason_required", "사유를 5자 이상 적어 주세요.");
  if (typeof input.requestId !== "string" || input.requestId.length < 8 || input.requestId.length > 128) invalid("invalid_request_id");
  const ids = [...new Set(input.accountIds.map((raw) => requireAccountId(raw)))];
  if (ids.length === 0 || ids.length > RESET_MAX_ACCOUNTS) invalid("too_many_accounts", `한 번에 ${RESET_MAX_ACCOUNTS}개까지 초기화할 수 있습니다.`);
  if (actor.accountType === "chair") {
    if (ids.length > CHAIR_RESET_LIMIT) precondition("chair_request_limit", "한 번에 5개까지입니다. 더 필요하면 관리자에게 요청해 주세요.");
    // Up-front daily check (re-checked per account at commit). Accounts already counted today are not counted again.
    if (actor.scopeCode) {
      const daily = await chairResetDailyRef(actor.scopeCode, pacificDate(new Date())).get();
      const counted: string[] = (daily.get("accountIds") as string[] | undefined) ?? [];
      const ops = await Promise.all(ids.map((id) => resetOpRef(resetOpIdOf(id, input.requestId)).get()));
      const fresh = ids.filter((id, i) => !counted.includes(id) && !ops[i].exists);
      if (fresh.length && counted.length + fresh.length > CHAIR_RESET_LIMIT) {
        precondition("chair_daily_limit", "오늘 위원회 초기화 한도(5개)를 넘습니다. 관리자에게 요청해 주세요.");
      }
    }
  }
  const full: Required<ResetInput> = { accountIds: ids, reason: input.reason.trim(), requestId: input.requestId, source: input.source ?? "manual" };
  const results: ResetResult[] = [];
  for (const id of ids) {
    try {
      results.push(await resetOne(actor, id, full));
    } catch (e) {
      const r = reasonOf(e);
      results.push({ accountId: id, outcome: r.outcome, reason: r.reason });
    }
  }
  return { results };
}

export const resetAccountsDef = defineCallable(
  {
    schema: z.object({
      accountIds: z.array(z.string().max(100)).min(1).max(RESET_MAX_ACCOUNTS),
      reason: z.string().max(200),
      requestId: z.string().min(8).max(128),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["admin", "chair"], recentAuthSeconds: REAUTH_SECONDS });
    return resetAccountsCore(s, { accountIds: data.accountIds, reason: data.reason, requestId: data.requestId });
  },
);

// ---------- 9.14.10 D 감시: departments a chair reset, redirected to one leader the same day ----------

export const WATCH_MIN_DEPARTMENTS = 2;

/**
 * For each chairResetDaily record of `date`: departments reset by the committee's chair that day whose current
 * redirect was set that same day by that chair, grouped by target leader. Two or more to one leader -> admin mail
 * (once per committee/date/leader). Run daily for the previous Pacific day (accounts/cleanup.ts).
 */
export async function checkChairResetRedirects(date: string): Promise<number> {
  const recs = await db.collection("chairResetDaily").where("date", "==", date).get();
  let sent = 0;
  for (const rec of recs.docs) {
    const cc = String(rec.get("committeeCode"));
    const chairs = new Set((rec.get("chairAccountIds") as string[] | undefined) ?? []);
    const deptCodes = ((rec.get("deptCodes") as (string | null)[] | undefined) ?? []).filter((x): x is string => !!x);
    const byTarget = new Map<string, { chair: string; codes: string[] }>();
    for (const code of deptCodes) {
      const r = (await db.doc(`departments/${code}`).get()).get("redirect") as
        | { toId?: string; setBy?: { accountId?: string }; setAt?: Timestamp }
        | null
        | undefined;
      const by = r?.setBy?.accountId;
      if (!r?.toId || !by || !chairs.has(by) || !r.setAt || pacificDate(r.setAt.toDate()) !== date) continue;
      const g = byTarget.get(r.toId) ?? { chair: by, codes: [] };
      g.codes.push(code);
      byTarget.set(r.toId, g);
    }
    for (const [toId, g] of byTarget) {
      if (g.codes.length < WATCH_MIN_DEPARTMENTS) continue;
      const key = `chair_reset_redirect_watch:${cc}:${date}:${toId}`;
      await db.runTransaction(async (tx) => {
        const ev = await tx.get(db.doc(`mailEvents/${key.replace(/[\/]/g, "_")}`));
        if (ev.exists) return;
        enqueueMail(tx, {
          type: "chair_reset_redirect_watch",
          to: [ADMINS_RECIPIENT],
          data: { committeeCode: cc, date, chairAccountId: g.chair, toAccountId: toId, departmentCodes: g.codes.sort() },
          dedupeKey: key,
        });
        sent++;
      });
    }
  }
  return sent;
}
