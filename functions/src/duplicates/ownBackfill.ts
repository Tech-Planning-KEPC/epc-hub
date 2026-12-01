// claimantEmailKey on receiptMetaKeys/{date_amount}/members (design.md 6.10 구성원 문서에 청구자 이메일 키 추가).
//
// backfillMemberEmailKeys: for every member without the key (or with a key different from its claim's), copy the
//   claim's claimantEmailKey with an update guarded by the member's last update time. Only that one field is
//   written; summary docs (activeCount, merchantCounts, version) are never touched. Idempotent: members that already
//   carry the right key are skipped, so re-running continues where it stopped. A member deleted or rewritten in the
//   meantime is re-read once; new writes carry the key already (reserve.ts).
// reconcileMemberEmailKeys: every member has a key and it equals its claim's key. Members created or changed while
//   the backfill ran are covered because this pass reads everything again. The result is stored in
//   ownDupMigration/memberEmailKeys; it never flips settings/features.ownDuplicateCheck (an operator does).
import { FieldPath, type DocumentSnapshot } from "firebase-admin/firestore";
import type { Claim } from "../shared/types";
import { db, Timestamp } from "../lib/firebase";
import { refs } from "./keys";
import type { MemberDoc } from "./model";

const KEY_PAGE = 100;
const LIST_MAX = 200;
export const migrationRef = () => db.doc("ownDupMigration/memberEmailKeys");

async function* allMetaKeys(startAfter?: string): AsyncGenerator<string> {
  let last = startAfter ?? null;
  for (;;) {
    let q = db.collection("receiptMetaKeys").orderBy(FieldPath.documentId()).select().limit(KEY_PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    for (const d of snap.docs) yield d.id;
    if (snap.size < KEY_PAGE) return;
    last = snap.docs[snap.size - 1].id;
  }
}

/** Member documents of one key (all of them; members are one per receipt). */
async function membersOf(metaKey: string): Promise<DocumentSnapshot[]> {
  const out: DocumentSnapshot[] = [];
  let last: DocumentSnapshot | null = null;
  for (;;) {
    let q = refs.members(metaKey).orderBy(FieldPath.documentId()).limit(500);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    out.push(...snap.docs);
    if (snap.size < 500) return out;
    last = snap.docs[snap.size - 1];
  }
}

function claimCache() {
  const m = new Map<string, string | null>();
  return async (claimId: string) => {
    if (!m.has(claimId)) {
      const c = (await refs.claim(claimId).get()).data() as Claim | undefined;
      m.set(claimId, c?.claimantEmailKey ?? null);
    }
    return m.get(claimId)!;
  };
}

export interface MemberBackfillReport {
  keys: number;
  members: number;
  updated: number;
  alreadyDone: number;
  failed: string[];
  lastKey: string | null;
}

export async function backfillMemberEmailKeys(
  opts: { startAfter?: string; maxKeys?: number; log?: (s: string) => void } = {},
): Promise<MemberBackfillReport> {
  const report: MemberBackfillReport = { keys: 0, members: 0, updated: 0, alreadyDone: 0, failed: [], lastKey: null };
  const keyOf = claimCache();
  for await (const metaKey of allMetaKeys(opts.startAfter)) {
    if (opts.maxKeys !== undefined && report.keys >= opts.maxKeys) break;
    report.keys++;
    report.lastKey = metaKey;
    for (const snap of await membersOf(metaKey)) {
      report.members++;
      const r = await fillOne(snap, keyOf);
      if (r === "updated") report.updated++;
      else if (r === "done") report.alreadyDone++;
      else if (report.failed.length < LIST_MAX) report.failed.push(`${snap.ref.path}: ${r}`);
    }
    opts.log?.(`${metaKey}: members done`);
  }
  await migrationRef().set({ backfill: { ...report, failed: report.failed.slice(0, 50), at: Timestamp.now() } }, { merge: true });
  return report;
}

async function fillOne(snap: DocumentSnapshot, keyOf: (id: string) => Promise<string | null>, retry = true): Promise<string> {
  const m = snap.data() as MemberDoc | undefined;
  if (!m) return "member_missing";
  if (m.kind !== undefined && m.kind !== "meta") return "done";
  const want = await keyOf(m.claimId);
  if (!want) return "claim_missing";
  if (m.claimantEmailKey === want) return "done";
  try {
    // Update (not set): a member deleted meanwhile is not recreated; the precondition keeps a concurrent rewrite.
    await snap.ref.update({ claimantEmailKey: want }, { lastUpdateTime: snap.updateTime! });
    return "updated";
  } catch (e) {
    if (!retry) return `write_failed: ${(e as Error).message}`;
    return fillOne(await snap.ref.get(), keyOf, false);
  }
}

export interface MemberReconcileReport {
  match: boolean;
  keys: number;
  members: number;
  missing: number;
  mismatched: number;
  claimMissing: number;
  samples: string[];
}

export async function reconcileMemberEmailKeys(opts: { log?: (s: string) => void } = {}): Promise<MemberReconcileReport> {
  const r: MemberReconcileReport = { match: true, keys: 0, members: 0, missing: 0, mismatched: 0, claimMissing: 0, samples: [] };
  const keyOf = claimCache();
  const note = (s: string) => r.samples.length < LIST_MAX && r.samples.push(s);
  for await (const metaKey of allMetaKeys()) {
    r.keys++;
    for (const snap of await membersOf(metaKey)) {
      const m = snap.data() as MemberDoc;
      if (m.kind !== undefined && m.kind !== "meta") continue;
      r.members++;
      const want = await keyOf(m.claimId);
      if (!want) {
        r.claimMissing++;
        note(`claim missing: ${snap.ref.path}`);
      } else if (!m.claimantEmailKey) {
        r.missing++;
        note(`no key: ${snap.ref.path}`);
      } else if (m.claimantEmailKey !== want) {
        r.mismatched++;
        note(`key differs from claim: ${snap.ref.path}`);
      }
    }
    opts.log?.(`${metaKey}: checked`);
  }
  r.match = r.missing === 0 && r.mismatched === 0 && r.claimMissing === 0;
  await migrationRef().set({ reconcile: { ...r, samples: r.samples.slice(0, 50), at: Timestamp.now() } }, { merge: true });
  return r;
}
