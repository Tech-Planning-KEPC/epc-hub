// Item codes: add / rename / show-hide / deactivate / reactivate, and delete (design 4.2, 5.3).
// Finance only. Every change is one transaction on itemCodes/{code}. Submission reads the same doc and
// increments usedCount in its own transaction, so "check usedCount == 0, then delete" cannot race a submit.
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db, FieldValue } from "../lib/firebase";
import { requireStaff, recheckStaffInTx } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { invalid, notFound, precondition } from "../lib/errors";
import {
  DEPARTMENT_CODE_RE,
  ITEM_CODE_RE,
  NAME_MAX,
  cleanName,
  departmentOfItem,
  orgStatusOf,
  type DepartmentDoc,
  type ItemCodeDoc,
} from "./model";
import { clearPublicCodesCache } from "./publicCodes";

const nameSchema = z.string().transform(cleanName).pipe(z.string().min(1).max(NAME_MAX));
// Format errors get their own reason so the screen can explain the rule (4.2 항목 코드 추가 검증).
const itemCodeSchema = z.string().trim().max(12);

const upsertSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("create"),
    departmentCode: z.string().regex(DEPARTMENT_CODE_RE),
    code: itemCodeSchema,
    name: nameSchema,
    claimable: z.boolean().default(true),
  }),
  z.object({
    mode: z.literal("update"),
    code: z.string().regex(ITEM_CODE_RE),
    name: nameSchema.optional(),
    claimable: z.boolean().optional(),
    /** false = 사용 중지, true = 다시 켜기 (4.2: 사용 중지된 코드는 다시 켤 수 있다). */
    active: z.boolean().optional(),
  }),
]);

export const upsertItemCodeDef = defineCallable({ schema: upsertSchema }, async (data, req) => {
  const s = await requireStaff(req, { types: ["finance"] });
  const actorRef = { accountId: s.accountId, authUid: s.uid };

  if (data.mode === "create") {
    // 4.2 항목 코드 추가 검증: digits and dots only, starts with the chosen department, then 2+ digits.
    if (!ITEM_CODE_RE.test(data.code) || departmentOfItem(data.code) !== data.departmentCode) {
      invalid("item_code_format", "항목 코드 형식이 올바르지 않습니다.");
    }
  }

  const result = await db.runTransaction(async (tx) => {
    const ref = db.doc(`itemCodes/${data.code}`);
    if (data.mode === "create") {
      const deptRef = db.doc(`departments/${data.departmentCode}`);
      const [snap, deptSnap] = await Promise.all([tx.get(ref), tx.get(deptRef)]);
      await recheckStaffInTx(tx, s);
      const dept = deptSnap.data() as DepartmentDoc | undefined;
      if (!dept) notFound("department_not_found", "부서를 찾을 수 없습니다.");
      if (orgStatusOf(dept) !== "active") precondition("department_inactive", "사용 중지된 부서입니다.");
      // Existing codes are rejected even when deactivated; those are turned back on instead (4.2).
      if (snap.exists) precondition("item_code_exists", "이미 있는 항목 코드입니다.");
      const doc: ItemCodeDoc = {
        code: data.code,
        departmentCode: dept.code,
        committeeCode: dept.committeeCode,
        name: data.name,
        claimable: data.claimable,
        active: true,
        usedCount: 0,
        createdAt: FieldValue.serverTimestamp() as any,
        createdBy: s.accountId,
        updatedAt: FieldValue.serverTimestamp() as any,
        updatedBy: s.accountId,
      };
      tx.create(ref, doc);
      writeAudit(tx, {
        action: "code.item.create",
        actor: actorRef,
        target: `itemCodes/${data.code}`,
        details: { name: data.name, claimable: data.claimable },
      });
      return { code: data.code, action: "created" as const };
    }

    const snap = await tx.get(ref);
    await recheckStaffInTx(tx, s);
    const cur = snap.data() as ItemCodeDoc | undefined;
    if (!cur) notFound("item_code_not_found", "항목 코드를 찾을 수 없습니다.");
    const patch: Partial<ItemCodeDoc> = {};
    if (data.name !== undefined && data.name !== cur.name) patch.name = data.name;
    if (data.claimable !== undefined && data.claimable !== cur.claimable) patch.claimable = data.claimable;
    if (data.active !== undefined && data.active !== cur.active) patch.active = data.active;
    if (Object.keys(patch).length === 0) return { code: data.code, action: "unchanged" as const };
    tx.update(ref, { ...patch, updatedAt: FieldValue.serverTimestamp(), updatedBy: s.accountId });
    writeAudit(tx, {
      action: "code.item.update",
      actor: actorRef,
      target: `itemCodes/${data.code}`,
      details: {
        before: Object.fromEntries(Object.keys(patch).map((k) => [k, (cur as any)[k]])),
        after: patch,
      },
    });
    return { code: data.code, action: "updated" as const };
  });
  clearPublicCodesCache();
  return result;
});

/**
 * One "삭제" button (4.2): never-used codes are deleted; used codes are only deactivated so past claims keep
 * their name. The choice is made inside the transaction on the same doc that submission increments.
 */
export const deleteItemCodeDef = defineCallable({ schema: z.object({ code: z.string().regex(ITEM_CODE_RE) }) }, async (data, req) => {
  const s = await requireStaff(req, { types: ["finance"] });
  const result = await db.runTransaction(async (tx) => {
    const ref = db.doc(`itemCodes/${data.code}`);
    const snap = await tx.get(ref);
    await recheckStaffInTx(tx, s);
    const cur = snap.data() as ItemCodeDoc | undefined;
    if (!cur) notFound("item_code_not_found", "항목 코드를 찾을 수 없습니다.");
    const actor = { accountId: s.accountId, authUid: s.uid };
    if ((cur.usedCount ?? 0) === 0) {
      tx.delete(ref);
      writeAudit(tx, { action: "code.item.delete", actor, target: `itemCodes/${data.code}`, details: { name: cur.name } });
      return { code: data.code, action: "deleted" as const };
    }
    if (!cur.active) return { code: data.code, action: "already_inactive" as const, usedCount: cur.usedCount };
    tx.update(ref, { active: false, updatedAt: FieldValue.serverTimestamp(), updatedBy: s.accountId });
    writeAudit(tx, {
      action: "code.item.deactivate",
      actor,
      target: `itemCodes/${data.code}`,
      details: { name: cur.name, usedCount: cur.usedCount },
    });
    return { code: data.code, action: "deactivated" as const, usedCount: cur.usedCount };
  });
  clearPublicCodesCache();
  return result;
});
