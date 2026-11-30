// Committees and departments: create / edit (admin only, design 4.2, 5.1, 5.2).
// Creating a claimable committee/department also creates its position account in the same transaction
// (committee -> "{slug}-chair" chair account, department -> "{slug}" dept account; 2.2, 9.1, appendix A).
// Deactivation is a separate function (deactivate.ts). Not-claimable ones may exist without an account.
import { z } from "zod";
import type { Transaction } from "firebase-admin/firestore";
import { defineCallable } from "../lib/callable";
import { db, FieldValue } from "../lib/firebase";
import { requireStaff, recheckStaffInTx, type StaffSession } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { invalid, notFound, precondition } from "../lib/errors";
import type { UserAccount } from "../shared/types";
import { prepareEnsurePositionAccount, type EnsurePrep, type PositionAccountSpec } from "../accounts/contract";
import {
  COMMITTEE_CODE_RE,
  DEPARTMENT_CODE_RE,
  NAME_MAX,
  SLUG_MAX,
  SLUG_RE,
  chairAccountId,
  cleanName,
  committeeOfDepartment,
  isReservedAccountId,
  orgStatusOf,
  type CommitteeDoc,
  type DepartmentDoc,
} from "./model";
import { clearPublicCodesCache } from "./publicCodes";

const nameSchema = z.string().transform(cleanName).pipe(z.string().min(1).max(NAME_MAX));
const slugSchema = z.string().trim().toLowerCase().max(SLUG_MAX);
const sortSchema = z.number().int().min(0).max(9999);

function checkSlug(slug: string, kind: "committee" | "department") {
  if (!SLUG_RE.test(slug)) invalid("slug_format", "영어 이름 형식이 올바르지 않습니다.");
  const accountId = kind === "committee" ? chairAccountId(slug) : slug;
  // A department slug ending in "-chair" would look like (and could collide with) a chair account id.
  if (isReservedAccountId(slug) || isReservedAccountId(accountId) || (kind === "department" && slug.endsWith("-chair"))) {
    invalid("slug_reserved", "쓸 수 없는 영어 이름입니다.");
  }
  return accountId;
}

interface AccountPlan {
  spec: PositionAccountSpec;
  prep: EnsurePrep;
}

/**
 * Reads for ensuring the position account: refuse an id already used by a different position (any type/scope),
 * and refuse a slug already used by another committee/department. READS ONLY.
 */
async function planAccount(
  tx: Transaction,
  kind: "committee" | "department",
  code: string,
  slug: string,
  spec: PositionAccountSpec,
): Promise<AccountPlan> {
  const [userSnap, sameSlug] = await Promise.all([
    tx.get(db.doc(`users/${spec.accountId}`)),
    tx.get(db.collection(kind === "committee" ? "committees" : "departments").where("slug", "==", slug).limit(2)),
  ]);
  if (sameSlug.docs.some((d) => d.id !== code)) precondition("slug_taken", "이미 쓰고 있는 영어 이름입니다.");
  const u = userSnap.data() as UserAccount | undefined;
  if (u && (u.accountType !== spec.accountType || u.scopeCode !== spec.scopeCode)) {
    precondition("account_id_taken", "이 영어 이름으로 된 계정이 이미 다른 직책에 쓰이고 있습니다.");
  }
  if (u && u.status === "closed") {
    // A closed account is kept for records (9.9) and is never reopened by creating a new org.
    precondition("account_closed", "이 영어 이름의 계정은 종료되었습니다. 다른 영어 이름을 쓰세요.");
  }
  const prep = await prepareEnsurePositionAccount(tx, spec);
  return { spec, prep };
}

const committeeSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("create"),
    code: z.string().trim().regex(COMMITTEE_CODE_RE),
    name: nameSchema,
    slug: slugSchema.optional(),
    claimable: z.boolean().default(true),
    sortOrder: sortSchema.optional(),
  }),
  z.object({
    mode: z.literal("update"),
    code: z.string().trim().regex(COMMITTEE_CODE_RE),
    name: nameSchema.optional(),
    slug: slugSchema.optional(), // only to set a missing slug (not-claimable -> claimable)
    claimable: z.boolean().optional(),
    sortOrder: sortSchema.optional(),
    /** true: cancel a deactivation that is still `closing` (its account was not closed yet). */
    reactivate: z.literal(true).optional(),
  }),
]);

const departmentSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("create"),
    code: z.string().trim().regex(DEPARTMENT_CODE_RE),
    name: nameSchema,
    slug: slugSchema.optional(),
    claimable: z.boolean().default(true),
    sortOrder: sortSchema.optional(),
  }),
  z.object({
    mode: z.literal("update"),
    code: z.string().trim().regex(DEPARTMENT_CODE_RE),
    name: nameSchema.optional(),
    slug: slugSchema.optional(),
    claimable: z.boolean().optional(),
    sortOrder: sortSchema.optional(),
    reactivate: z.literal(true).optional(),
  }),
]);

type OrgKind = "committee" | "department";

interface OrgUpdateInput {
  name?: string;
  slug?: string;
  claimable?: boolean;
  sortOrder?: number;
  reactivate?: true;
}

/**
 * Common update logic. Returns the patch and an optional account plan (when the org becomes claimable and has
 * no account yet). READS ONLY (planAccount reads).
 */
async function planUpdate(
  tx: Transaction,
  kind: OrgKind,
  cur: CommitteeDoc | DepartmentDoc,
  input: OrgUpdateInput,
  makeSpec: (slug: string, name: string) => PositionAccountSpec,
) {
  const status = orgStatusOf(cur);
  const patch: Record<string, unknown> = {};
  const name = input.name ?? cur.name;
  if (input.name !== undefined && input.name !== cur.name) patch.name = input.name;
  if (input.sortOrder !== undefined && input.sortOrder !== cur.sortOrder) patch.sortOrder = input.sortOrder;
  if (input.slug !== undefined && cur.slug && input.slug !== cur.slug) {
    // The slug is the account id (5.1, 5.2); changing it would orphan the account and its history.
    precondition("slug_immutable", "영어 이름(계정 아이디)은 바꿀 수 없습니다.");
  }
  if (input.reactivate) {
    if (status === "closed") precondition("org_closed", "이미 종료되었습니다. 다시 켤 수 없습니다.");
    if (status === "closing") {
      patch.active = true;
      patch.status = "active";
      patch.closingAt = null;
      patch.deactivateReason = null;
    }
  }
  if (input.claimable !== undefined && input.claimable !== cur.claimable) {
    if (status === "closed") precondition("org_closed", "이미 종료되었습니다.");
    patch.claimable = input.claimable;
  }
  const claimable = (patch.claimable as boolean | undefined) ?? cur.claimable;
  const accountField = kind === "committee" ? "chairId" : "leaderId";
  const hasAccount = (cur as any)[accountField] != null;
  let plan: AccountPlan | null = null;
  // "청구 가능한 위원회·부서면 항상 계정이 있음" (5.1, 5.2): create it when it becomes claimable.
  if (claimable && !hasAccount && status !== "closed") {
    const slug = cur.slug || input.slug;
    if (!slug) invalid("slug_required", "청구 가능하게 하려면 영어 이름이 필요합니다.");
    const accountId = checkSlug(slug, kind);
    plan = await planAccount(tx, kind, cur.code, slug, makeSpec(slug, name));
    if (!cur.slug) patch.slug = slug;
    patch[accountField] = accountId;
  } else if (!cur.slug && input.slug) {
    checkSlug(input.slug, kind);
    await planSlugOnly(tx, kind === "committee" ? "committees" : "departments", cur.code, input.slug);
    patch.slug = input.slug;
  }
  return { patch, plan };
}

function commitPlan(tx: Transaction, s: StaffSession, plan: AccountPlan | null) {
  if (plan) plan.prep.commit(tx, { accountId: s.accountId, authUid: s.uid });
}

const committeeSpec = (code: string) => (slug: string, name: string): PositionAccountSpec => ({
  accountId: chairAccountId(slug),
  accountType: "chair",
  scopeCode: code,
  label: `${name} 위원장`,
});

const departmentSpec = (code: string) => (slug: string, name: string): PositionAccountSpec => ({
  accountId: slug,
  accountType: "dept",
  scopeCode: code,
  label: `${name} 부장`,
});

export const adminUpsertCommitteeDef = defineCallable({ schema: committeeSchema }, async (data, req) => {
  const s = await requireStaff(req, { types: ["admin"] });
  const actor = { accountId: s.accountId, authUid: s.uid };
  if (data.mode === "create" && data.claimable && !data.slug) invalid("slug_required", "영어 이름이 필요합니다.");
  if (data.mode === "create" && data.slug) checkSlug(data.slug, "committee");

  const result = await db.runTransaction(async (tx) => {
    const ref = db.doc(`committees/${data.code}`);
    const snap = await tx.get(ref);
    if (data.mode === "create") {
      if (snap.exists) precondition("code_exists", "이미 있는 위원회 번호입니다.");
      const plan =
        data.claimable && data.slug
          ? await planAccount(tx, "committee", data.code, data.slug, committeeSpec(data.code)(data.slug, data.name))
          : data.slug
            ? (await planSlugOnly(tx, "committees", data.code, data.slug), null)
            : null;
      await recheckStaffInTx(tx, s);
      const doc: CommitteeDoc = {
        code: data.code,
        name: data.name,
        slug: data.slug ?? "",
        sortOrder: data.sortOrder ?? Number(data.code),
        claimable: data.claimable,
        active: true,
        status: "active",
        chairId: plan ? plan.spec.accountId : null,
        updatedAt: FieldValue.serverTimestamp() as any,
        updatedBy: s.accountId,
      };
      tx.create(ref, doc);
      commitPlan(tx, s, plan);
      writeAudit(tx, {
        action: "code.committee.create",
        actor,
        target: `committees/${data.code}`,
        details: { name: data.name, slug: doc.slug, claimable: doc.claimable, chairId: doc.chairId },
      });
      return { code: data.code, action: "created" as const, accountId: doc.chairId };
    }

    const cur = snap.data() as CommitteeDoc | undefined;
    if (!cur) notFound("committee_not_found", "위원회를 찾을 수 없습니다.");
    const { patch, plan } = await planUpdate(tx, "committee", cur, data, committeeSpec(cur.code));
    await recheckStaffInTx(tx, s);
    if (Object.keys(patch).length === 0) return { code: data.code, action: "unchanged" as const, accountId: cur.chairId };
    tx.update(ref, { ...patch, updatedAt: FieldValue.serverTimestamp(), updatedBy: s.accountId });
    commitPlan(tx, s, plan);
    writeAudit(tx, {
      action: data.reactivate && patch.status ? "code.committee.reactivate" : "code.committee.update",
      actor,
      target: `committees/${data.code}`,
      details: { before: pick(cur, patch), after: patch },
    });
    return { code: data.code, action: "updated" as const, accountId: (patch.chairId as string) ?? cur.chairId };
  });
  clearPublicCodesCache();
  return result;
});

export const adminUpsertDepartmentDef = defineCallable({ schema: departmentSchema }, async (data, req) => {
  const s = await requireStaff(req, { types: ["admin"] });
  const actor = { accountId: s.accountId, authUid: s.uid };
  if (data.mode === "create" && data.claimable && !data.slug) invalid("slug_required", "영어 이름이 필요합니다.");
  if (data.mode === "create" && data.slug) checkSlug(data.slug, "department");
  const committeeCode = committeeOfDepartment(data.code);

  const result = await db.runTransaction(async (tx) => {
    const ref = db.doc(`departments/${data.code}`);
    if (data.mode === "create") {
      const [snap, cSnap] = await Promise.all([tx.get(ref), tx.get(db.doc(`committees/${committeeCode}`))]);
      if (snap.exists) precondition("code_exists", "이미 있는 부서 번호입니다.");
      const committee = cSnap.data() as CommitteeDoc | undefined;
      if (!committee) notFound("committee_not_found", "위원회를 찾을 수 없습니다.");
      if (orgStatusOf(committee) !== "active") precondition("committee_inactive", "사용 중지된 위원회입니다.");
      const plan =
        data.claimable && data.slug
          ? await planAccount(tx, "department", data.code, data.slug, departmentSpec(data.code)(data.slug, data.name))
          : data.slug
            ? (await planSlugOnly(tx, "departments", data.code, data.slug), null)
            : null;
      await recheckStaffInTx(tx, s);
      const doc: DepartmentDoc = {
        code: data.code,
        committeeCode,
        name: data.name,
        slug: data.slug ?? "",
        sortOrder: data.sortOrder ?? Number(data.code.split(".")[1]),
        claimable: data.claimable,
        active: true,
        status: "active",
        leaderId: plan ? plan.spec.accountId : null,
        redirectVersion: 0,
        redirect: null,
        updatedAt: FieldValue.serverTimestamp() as any,
        updatedBy: s.accountId,
      };
      tx.create(ref, doc);
      commitPlan(tx, s, plan);
      writeAudit(tx, {
        action: "code.department.create",
        actor,
        target: `departments/${data.code}`,
        details: { name: data.name, slug: doc.slug, claimable: doc.claimable, leaderId: doc.leaderId },
      });
      return { code: data.code, action: "created" as const, accountId: doc.leaderId };
    }

    const [snap, cSnap] = await Promise.all([tx.get(ref), tx.get(db.doc(`committees/${committeeCode}`))]);
    const cur = snap.data() as DepartmentDoc | undefined;
    if (!cur) notFound("department_not_found", "부서를 찾을 수 없습니다.");
    if (data.reactivate && orgStatusOf(cur) === "closing") {
      const committee = cSnap.data() as CommitteeDoc | undefined;
      if (!committee || orgStatusOf(committee) !== "active") {
        precondition("committee_inactive", "위원회가 사용 중지되어 부서를 다시 켤 수 없습니다.");
      }
    }
    const { patch, plan } = await planUpdate(tx, "department", cur, data, departmentSpec(cur.code));
    await recheckStaffInTx(tx, s);
    if (Object.keys(patch).length === 0) return { code: data.code, action: "unchanged" as const, accountId: cur.leaderId };
    tx.update(ref, { ...patch, updatedAt: FieldValue.serverTimestamp(), updatedBy: s.accountId });
    commitPlan(tx, s, plan);
    writeAudit(tx, {
      action: data.reactivate && patch.status ? "code.department.reactivate" : "code.department.update",
      actor,
      target: `departments/${data.code}`,
      details: { before: pick(cur, patch), after: patch },
    });
    return { code: data.code, action: "updated" as const, accountId: (patch.leaderId as string) ?? cur.leaderId };
  });
  clearPublicCodesCache();
  return result;
});

/** Not-claimable org created with a slug but no account: still keep slugs unique. READS ONLY. */
async function planSlugOnly(tx: Transaction, collection: string, code: string, slug: string) {
  const same = await tx.get(db.collection(collection).where("slug", "==", slug).limit(2));
  if (same.docs.some((d) => d.id !== code)) precondition("slug_taken", "이미 쓰고 있는 영어 이름입니다.");
}

function pick(cur: object, patch: Record<string, unknown>) {
  return Object.fromEntries(Object.keys(patch).map((k) => [k, (cur as any)[k] ?? null]));
}
