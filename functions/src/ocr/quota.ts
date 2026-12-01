// Auto-read counters in ocrQuota/{kind_key_period} (design.md 5.9, 6.9.3 진입 한도·사용량 한도, 6.9.1 켜기 한도).
// Keys are hashes (anonymous UID, client IP hash); periods are Pacific dates/months or 10-minute windows.
// Every counter doc carries expiresAt = creation + 40 days, purged by cleanupJobs (6.9.8).
import type { DocumentReference, DocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { db, Timestamp } from "../lib/firebase";
import { sha256Hex } from "../lib/links";
import { pacificDate } from "../shared/time";
import { OCR_LIMITS } from "./constants";
import { draftUsageRef } from "./model";
import type { OcrSettings } from "./settings";

interface QuotaDoc {
  count: number;
  expiresAt: Timestamp;
}

const DAY_MS = 86_400_000;
const h = (kind: string, v: string) => sha256Hex(`ocr:${kind}:${v}`).slice(0, 32);
export const quotaRef = (id: string) => db.doc(`ocrQuota/${id}`) as DocumentReference<QuotaDoc>;

export type EntryKind = "start" | "status" | "consent" | "warm";

const ENTRY_MAX: Record<EntryKind, { uid: number; ip: number }> = {
  start: { uid: OCR_LIMITS.entryStartUid, ip: OCR_LIMITS.entryStartIp },
  status: { uid: OCR_LIMITS.entryStatusUid, ip: OCR_LIMITS.entryStatusIp },
  consent: { uid: OCR_LIMITS.entryConsentUid, ip: OCR_LIMITS.entryConsentIp },
  warm: { uid: OCR_LIMITS.entryWarmUid, ip: OCR_LIMITS.entryWarmIp },
};

const counterDoc = (snap: DocumentSnapshot<QuotaDoc>, nowMs: number, by = 1): QuotaDoc => {
  const d = snap.data();
  return {
    count: (d?.count ?? 0) + by,
    expiresAt: d?.expiresAt ?? Timestamp.fromMillis(nowMs + OCR_LIMITS.quotaRetentionDays * DAY_MS),
  };
};

/**
 * Entry limit (before Storage or the model are touched): counts one hit for the UID and the IP of this kind.
 * Returns false when either is over (nothing counted then). Counted for cached and failing requests too.
 */
export async function hitEntryLimit(kind: EntryKind, uid: string, ip: string, nowMs = Date.now()): Promise<boolean> {
  const win = Math.floor(nowMs / 1000 / OCR_LIMITS.entryWindowSeconds);
  const refs = [quotaRef(`entry_${kind}_uid_${h("uid", uid)}_${win}`), quotaRef(`entry_${kind}_ip_${h("ip", ip)}_${win}`)];
  const max = [ENTRY_MAX[kind].uid, ENTRY_MAX[kind].ip];
  return db.runTransaction(async (tx) => {
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    if (snaps.some((s, i) => (s.data()?.count ?? 0) >= max[i])) return false;
    snaps.forEach((s, i) => tx.set(refs[i], counterDoc(s, nowMs)));
    return true;
  });
}

export const pacificMonth = (nowMs: number) => pacificDate(new Date(nowMs)).slice(0, 7);

export const usageRefs = (draftId: string, uid: string, ip: string, nowMs: number) => {
  const day = pacificDate(new Date(nowMs));
  const month = day.slice(0, 7);
  return {
    draft: draftUsageRef(draftId),
    uidDay: quotaRef(`use_uid_${h("uid", uid)}_${day}`),
    ipDay: quotaRef(`use_ip_${h("ip", ip)}_${day}`),
    churchDay: quotaRef(`use_church_${day}`),
    churchMonth: quotaRef(`use_church_${month}`),
  };
};

/**
 * Usage limits (Pacific date and month, reset at midnight): draft 40, UID/day 60, IP/day 300, church/day
 * dailyLimit, church/month monthlyLimit. Reads the five counters in the caller's transaction; `commit` adds one to
 * each. `ok` false = at least one is full, and nothing may be written.
 */
export async function prepareUsage(tx: Transaction, a: { draftId: string; uid: string; ip: string; nowMs: number; settings: OcrSettings }) {
  const r = usageRefs(a.draftId, a.uid, a.ip, a.nowMs);
  const [draft, uidDay, ipDay, churchDay, churchMonth] = await Promise.all([
    tx.get(r.draft),
    tx.get(r.uidDay),
    tx.get(r.ipDay),
    tx.get(r.churchDay),
    tx.get(r.churchMonth),
  ]);
  const c = (s: DocumentSnapshot<{ count: number }>) => s.data()?.count ?? 0;
  const ok =
    c(draft) < OCR_LIMITS.perDraft &&
    c(uidDay) < OCR_LIMITS.perUidDay &&
    c(ipDay) < OCR_LIMITS.perIpDay &&
    c(churchDay) < a.settings.dailyLimit &&
    c(churchMonth) < a.settings.monthlyLimit;
  return {
    ok,
    commit(t: Transaction) {
      t.set(r.draft, { count: c(draft) + 1 });
      t.set(r.uidDay, counterDoc(uidDay, a.nowMs));
      t.set(r.ipDay, counterDoc(ipDay, a.nowMs));
      t.set(r.churchDay, counterDoc(churchDay, a.nowMs));
      t.set(r.churchMonth, counterDoc(churchMonth, a.nowMs));
    },
  };
}

/** Current church-wide usage (admin screen). */
export async function churchUsage(nowMs = Date.now()) {
  const day = pacificDate(new Date(nowMs));
  const month = day.slice(0, 7);
  const [d, m] = await db.getAll(quotaRef(`use_church_${day}`), quotaRef(`use_church_${month}`));
  return { day, month, dayCount: Number(d.get("count") ?? 0), monthCount: Number(m.get("count") ?? 0) };
}
