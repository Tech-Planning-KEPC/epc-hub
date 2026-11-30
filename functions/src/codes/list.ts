// adminListCodes: full code tree for the finance (/finance/codes) and admin (/admin/codes) screens (design 4.2, 10.2).
// Includes inactive/closing/closed entries and usedCount. Admins also get the linked position accounts' status.
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db } from "../lib/firebase";
import { requireStaff } from "../lib/session";
import type { UserAccount } from "../shared/types";
import { compareCodes, orgStatusOf, type CommitteeDoc, type DepartmentDoc, type ItemCodeDoc, type OrgStatus } from "./model";

export interface ListedCommittee {
  code: string;
  name: string;
  slug: string;
  sortOrder: number;
  claimable: boolean;
  active: boolean;
  status: OrgStatus;
  chairId: string | null;
  deactivateReason: string | null;
}

export interface ListedDepartment extends Omit<ListedCommittee, "chairId"> {
  committeeCode: string;
  leaderId: string | null;
  redirectToDeptCode: string | null;
}

export interface ListedItem {
  code: string;
  departmentCode: string;
  committeeCode: string;
  name: string;
  claimable: boolean;
  active: boolean;
  usedCount: number;
}

export interface CodeTree {
  committees: ListedCommittee[];
  departments: ListedDepartment[];
  items: ListedItem[];
  /** Admin only: status of linked position accounts by account id. */
  accounts?: Record<string, { status: UserAccount["status"]; holderName: string | null; openAssignments: number }>;
}

export const adminListCodesDef = defineCallable({ schema: z.object({}) }, async (_data, req): Promise<CodeTree> => {
  const s = await requireStaff(req, { types: ["admin", "finance"] });
  const [cs, ds, is] = await Promise.all([
    db.collection("committees").get(),
    db.collection("departments").get(),
    db.collection("itemCodes").get(),
  ]);
  const committees = cs.docs
    .map((d) => d.data() as CommitteeDoc)
    .map((c) => ({
      code: c.code,
      name: c.name,
      slug: c.slug,
      sortOrder: c.sortOrder,
      claimable: c.claimable,
      active: c.active,
      status: orgStatusOf(c),
      chairId: c.chairId ?? null,
      deactivateReason: c.deactivateReason ?? null,
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder || compareCodes(a.code, b.code));
  const departments = ds.docs
    .map((d) => d.data() as DepartmentDoc)
    .map((d) => ({
      code: d.code,
      committeeCode: d.committeeCode,
      name: d.name,
      slug: d.slug,
      sortOrder: d.sortOrder,
      claimable: d.claimable,
      active: d.active,
      status: orgStatusOf(d),
      leaderId: d.leaderId ?? null,
      deactivateReason: d.deactivateReason ?? null,
      redirectToDeptCode: d.redirect?.toDeptCode ?? null,
    }))
    .sort((a, b) => compareCodes(a.code, b.code));
  const items = is.docs
    .map((d) => d.data() as ItemCodeDoc)
    .map((i) => ({
      code: i.code,
      departmentCode: i.departmentCode,
      committeeCode: i.committeeCode,
      name: i.name,
      claimable: i.claimable,
      active: i.active,
      usedCount: i.usedCount ?? 0,
    }))
    .sort((a, b) => compareCodes(a.code, b.code));

  const tree: CodeTree = { committees, departments, items };
  if (s.accountType === "admin") {
    const ids = [...committees.map((c) => c.chairId), ...departments.map((d) => d.leaderId)].filter((x): x is string => !!x);
    const snaps = ids.length ? await db.getAll(...ids.map((id) => db.doc(`users/${id}`))) : [];
    tree.accounts = {};
    for (const snap of snaps) {
      const u = snap.data() as UserAccount | undefined;
      if (u) tree.accounts[snap.id] = { status: u.status, holderName: u.holderName ?? null, openAssignments: u.openAssignments ?? 0 };
    }
  }
  return tree;
});
