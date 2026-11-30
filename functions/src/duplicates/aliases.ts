// 상호 별칭 (design 6.8 ③ "상호가 별칭 목록상 같은 가게", 11 upsertMerchantAlias). One doc = one group of
// names that are the same store, e.g. { label: "Costco", names: ["Costco", "Costco Wholesale"] }.
// Aliases only feed reference candidates (③); they never block submission (② uses the narrow normalization).
import { z } from "zod";
import { normalizeMerchant } from "../shared/merchant";
import { LIMITS } from "../shared/constants";
import { defineCallable } from "../lib/callable";
import { actorOf, recheckStaffInTx, requireStaff } from "../lib/session";
import { writeAudit } from "../lib/audit";
import { db, Timestamp } from "../lib/firebase";
import { invalid, notFound, precondition } from "../lib/errors";
import { refs } from "./keys";

export interface MerchantAliasDoc {
  label: string;
  names: string[];
  keys: string[];
  createdAt: Timestamp;
  createdBy: string;
  updatedAt: Timestamp;
  updatedBy: string;
}

const MAX_NAMES = 20;

/** normalized merchant -> alias group id. */
export async function loadAliasIndex(): Promise<Map<string, string>> {
  const snap = await refs.aliases().get();
  const m = new Map<string, string>();
  snap.docs.forEach((d) => (d.data() as MerchantAliasDoc).keys.forEach((k) => m.set(k, d.id)));
  return m;
}

export const upsertMerchantAliasDef = defineCallable(
  {
    schema: z.object({
      id: z.string().min(1).max(64).optional(),
      label: z.string().trim().min(1).max(LIMITS.merchantMaxLen),
      names: z.array(z.string().trim().min(1).max(LIMITS.merchantMaxLen)).min(2).max(MAX_NAMES),
    }),
  },
  async (data, req) => {
    const s = await requireStaff(req, { types: ["finance"] });
    const pairs: { name: string; key: string }[] = [];
    for (const name of data.names) {
      const key = normalizeMerchant(name);
      if (!key) invalid("alias_name_empty", "정규화 후 빈 상호가 있습니다.");
      if (!pairs.some((p) => p.key === key)) pairs.push({ name, key });
    }
    if (pairs.length < 2) invalid("alias_needs_two", "서로 다른 상호가 두 개 이상 필요합니다.");
    const keys = pairs.map((p) => p.key);
    const ref = data.id ? refs.alias(data.id) : refs.aliases().doc();
    await db.runTransaction(async (tx) => {
      const existing = data.id ? await tx.get(ref) : null;
      if (data.id && !existing?.exists) notFound("alias_not_found");
      const taken = await tx.get(refs.aliases().where("keys", "array-contains-any", keys));
      const clash = taken.docs.find((d) => d.id !== ref.id);
      if (clash) precondition("alias_key_taken", "다른 별칭 묶음에 이미 들어 있는 상호입니다.", { label: (clash.data() as MerchantAliasDoc).label });
      const u = await recheckStaffInTx(tx, s);
      const now = Timestamp.now();
      const prev = existing?.data() as MerchantAliasDoc | undefined;
      const doc: MerchantAliasDoc = {
        label: data.label,
        names: pairs.map((p) => p.name),
        keys,
        createdAt: prev?.createdAt ?? now,
        createdBy: prev?.createdBy ?? s.accountId,
        updatedAt: now,
        updatedBy: s.accountId,
      };
      tx.set(ref, doc);
      writeAudit(tx, {
        action: "merchantAlias.upsert",
        actor: { accountId: s.accountId, authUid: s.uid },
        target: `merchantAliases/${ref.id}`,
        details: { label: data.label, names: doc.names, holderName: actorOf(s, u).holderName },
      });
    });
    return { id: ref.id };
  },
);

export const listMerchantAliasesDef = defineCallable({ schema: z.object({}) }, async (_data, req) => {
  await requireStaff(req, { types: ["finance"] });
  const snap = await refs.aliases().get();
  const items = snap.docs.map((d) => {
    const a = d.data() as MerchantAliasDoc;
    return { id: d.id, label: a.label, names: a.names, updatedAt: a.updatedAt?.toMillis() ?? null, updatedBy: a.updatedBy };
  });
  items.sort((a, b) => a.label.localeCompare(b.label));
  return { items };
});

export const deleteMerchantAliasDef = defineCallable({ schema: z.object({ id: z.string().min(1).max(64) }) }, async (data, req) => {
  const s = await requireStaff(req, { types: ["finance"] });
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(refs.alias(data.id));
    if (!snap.exists) notFound("alias_not_found");
    await recheckStaffInTx(tx, s);
    tx.delete(refs.alias(data.id));
    writeAudit(tx, {
      action: "merchantAlias.delete",
      actor: { accountId: s.accountId, authUid: s.uid },
      target: `merchantAliases/${data.id}`,
      details: { label: (snap.data() as MerchantAliasDoc).label },
    });
  });
  return { ok: true };
});
