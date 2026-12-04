// adminDeactivate: deactivate a committee/department and, once nothing is left, close its account
// (design 4.2, 6.7 위원회·부서 종료 / 복구와 조직 종료의 직렬화, 9.9, 9.12).
//
// Two transactions, never one:
//  1) active -> `closing` (active=false). This WRITES the org doc that submission (prepareDeptAssignment) and
//     cancelled-claim restore read, so any of those running concurrently either commits before (and is seen by
//     step 2) or retries and sees `closing` and refuses.
//  2) `closing` -> `closed` only when no unfinished claim (rejected included) is left for the org, its account has
//     no personal assignment, and (department) no other department redirects to it. Closing the account follows
//     the accounts module's common login-revocation transition (prepareClosePositionAccount, 9.12); the retired
//     Auth user is disabled after commit (disableRetiredLogin). Calling adminDeactivate again later retries step 2.
import { z } from "zod";
import { logger } from "firebase-functions/v2";
import { defineCallable } from "../lib/callable";
import { db, FieldValue } from "../lib/firebase";
import { requireStaff, recheckStaffInTx, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { notFound } from "../lib/errors";
import { LIMITS } from "../shared/constants";
import type { UserAccount } from "../shared/types";
import { prepareClosePositionAccount } from "../accounts/contract";
import { disableRetiredLogin } from "../accounts/revoke";
import { holderRevocationRef, revokeHolderSignaturesTx } from "../signatures/lifecycle";
import { cancelUncommittedSignatureDeletion, confirmSignatureDeletion, prepareSignatureDeletion, signatureDeletionRef, type SignatureDeletion } from "../signatures/ledger";
import {
  COMMITTEE_CODE_RE,
  DEPARTMENT_CODE_RE,
  UNFINISHED_STATUSES,
  orgStatusOf,
  type CommitteeDoc,
  type DepartmentDoc,
  type OrgStatus,
} from "./model";
import { clearPublicCodesCache } from "./publicCodes";

const schema = z.union([
  z.object({ kind: z.literal("committee"), code: z.string().regex(COMMITTEE_CODE_RE), reason: z.string().trim().max(LIMITS.reasonMaxLen).optional() }),
  z.object({ kind: z.literal("department"), code: z.string().regex(DEPARTMENT_CODE_RE), reason: z.string().trim().max(LIMITS.reasonMaxLen).optional() }),
]);

type Input = z.infer<typeof schema>;

export interface DeactivateResult {
  status: OrgStatus;
  /** Why it is not closed yet (empty when closed). Counts are capped at 50 ("50건 이상"). */
  blockers: { unfinishedClaims: number; openAssignments: number; redirectsFrom: string[] };
  accountId: string | null;
}

const COUNT_CAP = 50;
const collectionOf = (kind: Input["kind"]) => (kind === "committee" ? "committees" : "departments");

async function toClosing(s: StaffSession, input: Input): Promise<{ org: CommitteeDoc | DepartmentDoc; changed: boolean }> {
  return db.runTransaction(async (tx) => {
    const ref = db.doc(`${collectionOf(input.kind)}/${input.code}`);
    const snap = await tx.get(ref);
    await recheckStaffInTx(tx, s);
    const org = snap.data() as CommitteeDoc | DepartmentDoc | undefined;
    if (!org) notFound(input.kind === "committee" ? "committee_not_found" : "department_not_found");
    if (orgStatusOf(org) !== "active" && org.status) return { org, changed: false };
    tx.update(ref, {
      active: false,
      status: "closing",
      closingAt: FieldValue.serverTimestamp(),
      deactivateReason: input.reason || null,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: s.accountId,
    });
    writeAudit(tx, {
      action: `code.${input.kind}.deactivate`,
      actor: { accountId: s.accountId, authUid: s.uid },
      target: `${collectionOf(input.kind)}/${input.code}`,
      reason: input.reason || null,
    });
    return { org: { ...org, active: false, status: "closing" as const }, changed: true };
  });
}

async function tryClose(s: StaffSession, input: Input, deletion?: SignatureDeletion): Promise<DeactivateResult & { retiredUid: string | null }> {
  return db.runTransaction(async (tx) => {
    // READS (all before any write).
    const ref = db.doc(`${collectionOf(input.kind)}/${input.code}`);
    const field = input.kind === "committee" ? "committeeCode" : "departmentCode";
    const [snap, unfinished, redirects] = await Promise.all([
      tx.get(ref),
      tx.get(
        db.collection("claims").where(field, "==", input.code).where("status", "in", UNFINISHED_STATUSES).limit(COUNT_CAP),
      ),
      input.kind === "department"
        ? tx.get(db.collection("departments").where("redirect.toDeptCode", "==", input.code).limit(COUNT_CAP))
        : Promise.resolve(null),
    ]);
    const org = snap.data() as CommitteeDoc | DepartmentDoc | undefined;
    if (!org) notFound();
    const accountId = input.kind === "committee" ? (org as CommitteeDoc).chairId : (org as DepartmentDoc).leaderId;
    const user = accountId ? ((await tx.get(db.doc(`users/${accountId}`))).data() as UserAccount | undefined) ?? null : null;
    await recheckStaffInTx(tx, s);

    const status = orgStatusOf(org);
    const blockers = {
      unfinishedClaims: unfinished.size,
      openAssignments: user?.openAssignments ?? 0,
      redirectsFrom: (redirects?.docs ?? []).map((d) => d.id).filter((id) => id !== input.code),
    };
    if (status === "closed") return { status, blockers: empty(), accountId, retiredUid: null };
    if (status !== "closing" || blockers.unfinishedClaims > 0 || blockers.openAssignments > 0 || blockers.redirectsFrom.length > 0) {
      return { status, blockers, accountId, retiredUid: null };
    }
    // Common login-revocation transition owned by accounts (9.12); reads users/{id}, roles/finance, settings/admins.
    const closePrep = accountId ? await prepareClosePositionAccount(tx, accountId) : null;
    // An account in the middle of a reset already has a durable revocation for this holder.
    const sameRoundRevoked = user && accountId ? (await tx.get(holderRevocationRef(accountId, user.holderRound))).exists : false;
    if (closePrep?.needed && user && !sameRoundRevoked &&
        (!deletion || deletion.accountId !== accountId || deletion.holderRound !== user.holderRound)) {
      return { status, blockers, accountId, retiredUid: null };
    }

    // WRITES.
    if (closePrep?.needed && deletion && !sameRoundRevoked) revokeHolderSignaturesTx(tx, deletion, "closed");
    const actor = { accountId: s.accountId, authUid: s.uid };
    tx.update(ref, { status: "closed", closedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), updatedBy: s.accountId });
    writeAudit(tx, { action: `code.${input.kind}.close`, actor, target: `${collectionOf(input.kind)}/${input.code}` });
    const retiredUid = closePrep?.commit(tx, actor, `${input.kind}_closed:${input.code}`).retiredUid ?? null;
    return { status: "closed" as const, blockers: empty(), accountId, retiredUid };
  });
}

const empty = () => ({ unfinishedClaims: 0, openAssignments: 0, redirectsFrom: [] as string[] });

export const adminDeactivateDef = defineCallable({ schema }, async (data, req): Promise<DeactivateResult> => {
  const s = await requireStaff(req, { types: ["admin"] });
  const { changed, org } = await toClosing(s, data);
  if (changed) clearPublicCodesCache();
  // Test readiness in the same transaction that would close the code before writing a ledger entry.
  // With no prepared entry, an otherwise closable account remains in closing until the next step.
  let r = await tryClose(s, data);
  const accountId = data.kind === "committee" ? (org as CommitteeDoc).chairId : (org as DepartmentDoc).leaderId;
  if (r.status === "closing" && accountId && !r.blockers.unfinishedClaims && !r.blockers.openAssignments && !r.blockers.redirectsFrom.length) {
    const holderRound = (await db.doc(`users/${accountId}`).get()).get("holderRound") as number | undefined;
    if (typeof holderRound === "number") {
      const deletion = await prepareSignatureDeletion("holder", `close:${data.kind}:${data.code}`, accountId, holderRound);
      r = await tryClose(s, data, deletion);
      if ((await signatureDeletionRef(deletion.key).get()).exists) await confirmSignatureDeletion(deletion);
      else await cancelUncommittedSignatureDeletion(deletion);
    }
  }
  if (r.retiredUid) {
    // Cleanup after the transaction (9.12). On failure authAccounts.needsAuthDisable stays true for the cleanup job.
    if (!(await disableRetiredLogin(r.retiredUid))) logger.warn("disable retired login failed", { accountId: r.accountId });
  }
  return { status: r.status, blockers: r.blockers, accountId: r.accountId };
});
