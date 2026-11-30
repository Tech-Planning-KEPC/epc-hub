// Committee -> department -> item lists from getPublicCodes (codes module). Accepts either a nested shape
// ({ committees: [{ departments: [{ items }] }] }) or flat lists ({ committees, departments, items }).
import { call } from "../../../lib/api";

export interface PubItem { code: string; name: string }
export interface PubDept { code: string; name: string; items: PubItem[] }
export interface PubCommittee { code: string; name: string; departments: PubDept[] }

const byCode = (a: { code: string }, b: { code: string }) => a.code.localeCompare(b.code, "en", { numeric: true });

export function normalizeCodes(raw: any): PubCommittee[] {
  const committees: any[] = raw?.committees ?? [];
  const flatDepts: any[] | undefined = raw?.departments;
  const flatItems: any[] | undefined = raw?.items ?? raw?.itemCodes;
  return committees
    .map((c) => {
      const depts: any[] = c.departments ?? (flatDepts ?? []).filter((d) => d.committeeCode === c.code);
      return {
        code: String(c.code),
        name: String(c.name),
        departments: depts
          .map((d) => {
            const items: any[] = d.items ?? d.itemCodes ?? (flatItems ?? []).filter((i) => i.departmentCode === d.code);
            return { code: String(d.code), name: String(d.name), items: items.map((i) => ({ code: String(i.code), name: String(i.name) })).sort(byCode) };
          })
          .sort(byCode),
      };
    })
    .filter((c) => c.departments.length > 0)
    .sort(byCode);
}

let cache: Promise<PubCommittee[]> | null = null;
export function loadPublicCodes(): Promise<PubCommittee[]> {
  cache ??= call<unknown>("getPublicCodes").then(normalizeCodes).catch((e) => {
    cache = null;
    throw e;
  });
  return cache;
}
