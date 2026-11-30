// getPublicCodes: code + name of claimable, active committees/departments/items (design 4.1, 10.2, ch.11).
// No login needed (claimants are anonymous or not signed in yet); App Check applies via defineCallable.
// The code collections themselves are not public; this returns only code and name.
import { z } from "zod";
import { defineCallable } from "../lib/callable";
import { db } from "../lib/firebase";
import { compareCodes, orgStatusOf, type CommitteeDoc, type DepartmentDoc, type ItemCodeDoc } from "./model";

export interface PublicCodes {
  committees: { code: string; name: string }[];
  departments: { code: string; committeeCode: string; name: string }[];
  items: { code: string; departmentCode: string; name: string }[];
  generatedAt: number;
}

/** Instance-level cache. Submission re-checks everything on the server, so a short staleness is harmless (4.1). */
const CACHE_MS = 60_000;
let cache: { at: number; value: PublicCodes } | null = null;

export function clearPublicCodesCache() {
  cache = null;
}

const usable = (d: { active: boolean; claimable: boolean; status?: CommitteeDoc["status"] }) =>
  d.active && d.claimable && orgStatusOf(d) === "active";

export async function loadPublicCodes(): Promise<PublicCodes> {
  const [cs, ds, is] = await Promise.all([
    db.collection("committees").where("active", "==", true).where("claimable", "==", true).get(),
    db.collection("departments").where("active", "==", true).where("claimable", "==", true).get(),
    db.collection("itemCodes").where("active", "==", true).where("claimable", "==", true).get(),
  ]);
  const committees = cs.docs.map((d) => d.data() as CommitteeDoc).filter(usable);
  const okCommittees = new Set(committees.map((c) => c.code));
  const departments = ds.docs
    .map((d) => d.data() as DepartmentDoc)
    .filter((d) => usable(d) && okCommittees.has(d.committeeCode));
  const okDepartments = new Set(departments.map((d) => d.code));
  const items = is.docs
    .map((d) => d.data() as ItemCodeDoc)
    .filter((i) => i.active && i.claimable && okDepartments.has(i.departmentCode));

  const byCode = <T extends { code: string }>(a: T, b: T) => compareCodes(a.code, b.code);
  // Committees/departments with no remaining item are useless on the claim form; leave them out.
  const deptWithItems = new Set(items.map((i) => i.departmentCode));
  const shownDepts = departments.filter((d) => deptWithItems.has(d.code));
  const committeeWithDepts = new Set(shownDepts.map((d) => d.committeeCode));
  return {
    committees: committees
      .filter((c) => committeeWithDepts.has(c.code))
      .sort((a, b) => a.sortOrder - b.sortOrder || compareCodes(a.code, b.code))
      .map((c) => ({ code: c.code, name: c.name })),
    departments: shownDepts
      .sort((a, b) => compareCodes(a.code, b.code))
      .map((d) => ({ code: d.code, committeeCode: d.committeeCode, name: d.name })),
    items: items.sort(byCode).map((i) => ({ code: i.code, departmentCode: i.departmentCode, name: i.name })),
    generatedAt: Date.now(),
  };
}

export const getPublicCodesDef = defineCallable({ schema: z.object({}) }, async () => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const value = await loadPublicCodes();
  cache = { at: Date.now(), value };
  return value;
});
