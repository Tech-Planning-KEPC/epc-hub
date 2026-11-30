// adminDeactivate: deactivate a committee/department and, once nothing is left, close its account
// (design 4.2, 6.7 위원회·부서 종료 / 복구와 조직 종료의 직렬화, 9.9, 9.12).
//
// Two transactions, never one:
//  1) active -> `closing` (active=false). This WRITES the org doc that submission (prepareDeptAssignment) and
//     cancelled-claim restore read, so any of those running concurrently either commits before (and is seen by
//     step 2) or retries and sees `closing` and refuses.
//  2) `closing` -> `closed` only when no unfinished claim (rejected included) is left for the org, its account has
//     no personal assignment, and (department) no other department redirects to it. Closing the account follows
//     the common login-revocation transition (9.12). Calling adminDeactivate again later retries step 2.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { defineCallable } from "../lib/callable";
import { auth, db, FieldValue } from "../lib/firebase";
import { requireStaff, recheckStaffInTx, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { notFound } from "../lib/errors";
import { LIMITS } from "../shared/constants";
import type { AuthAccount, UserAccount } from "../shared/types";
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

async function tryClose(s: StaffSession, input: Input): Promise<DeactivateResult & { retiredUid: string | null }> {
  return db.runTransaction(async (tx) => {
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
    const acct = await readAccount(tx, accountId);
    await recheckStaffInTx(tx, s);

    const status = orgStatusOf(org);
    const blockers = {
      unfinishedClaims: unfinished.size,
      openAssignments: acct.user?.openAssignments ?? 0,
      redirectsFrom: (redirects?.docs ?? []).map((d) => d.id).filter((id) => id !== input.code),
    };
    if (status === "closed") return { status, blockers: empty(), accountId, retiredUid: null };
    if (status !== "closing" || blockers.unfinishedClaims > 0 || blockers.openAssignments > 0 || blockers.redirectsFrom.length > 0) {
      return { status, blockers, accountId, retiredUid: null };
    }

    tx.update(ref, { status: "closed", closedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(), updatedBy: s.accountId });
    const retiredUid = closeAccount(tx, acct);
    const actor = { accountId: s.accountId, authUid: s.uid };
    writeAudit(tx, { action: `code.${input.kind}.close`, actor, target: `${collectionOf(input.kind)}/${input.code}` });
    if (acct.user) {
      writeAudit(tx, {
        action: "account.close",
        actor,
        target: `users/${acct.user.accountId}`,
        details: { reason: `${input.kind}_closed`, code: input.code, retiredAuthUid: retiredUid },
      });
    }
    return { status: "closed" as const, blockers: empty(), accountId, retiredUid };
  });
}

const empty = () => ({ unfinishedClaims: 0, openAssignments: 0, redirectsFrom: [] as string[] });

interface AccountRead {
  user: UserAccount | null;
  authAcc: AuthAccount | null;
}

async function readAccount(tx: Transaction, accountId: string | null): Promise<AccountRead> {
  if (!accountId) return { user: null, authAcc: null };
  const uSnap = await tx.get(db.doc(`users/${accountId}`));
  const user = (uSnap.data() as UserAccount | undefined) ?? null;
  if (!user?.authUid) return { user, authAcc: null };
  const aSnap = await tx.get(db.doc(`authAccounts/${user.authUid}`));
  return { user, authAcc: (aSnap.data() as AuthAccount | undefined) ?? null };
}

/**
 * Login-revocation transition for "위원회·부서 종료에 따른 계정 종료" (9.12): epoch +1, clear authUid and retire
 * the login, status `closed`. Chair/dept accounts never touch roles/finance or settings/admins. WRITES ONLY.
 * TODO(accounts): replace with the accounts module's shared revocation helper once it exists.
 */
function closeAccount(tx: Transaction, acct: AccountRead): string | null {
  const u = acct.user;
  if (!u || u.status === "closed") return null;
  const epoch = (u.credentialControl?.epoch ?? 0) + 1;
  tx.update(db.doc(`users/${u.accountId}`), {
    status: "closed",
    authUid: null,
    credentialControl: { epoch, opId: null },
    closedAt: FieldValue.serverTimestamp(),
  });
  if (u.authUid && acct.authAcc && acct.authAcc.status !== "retired") {
    tx.update(db.doc(`authAccounts/${u.authUid}`), { status: "retired", retiredAt: FieldValue.serverTimestamp() });
  }
  return u.authUid ?? null;
}

export const adminDeactivateDef = defineCallable({ schema }, async (data, req): Promise<DeactivateResult> => {
  const s = await requireStaff(req, { types: ["admin"] });
  const { changed } = await toClosing(s, data);
  if (changed) clearPublicCodesCache();
  const r = await tryClose(s, data);
  if (r.retiredUid) {
    // Cleanup after the transaction (9.12: Auth user disabling follows the revocation).
    await auth.updateUser(r.retiredUid, { disabled: true }).catch((e) => logger.warn("disable auth user failed", { code: e?.code }));
  }
  return { status: r.status, blockers: r.blockers, accountId: r.accountId };
});
