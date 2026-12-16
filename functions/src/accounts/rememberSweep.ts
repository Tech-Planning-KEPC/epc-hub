// 9.10.2 F nightlySweep parts of 로그인 기기 기억 (7.5):
//  - devices past their last day -> endReason "expired" (transaction, re-read)
//  - rememberUntil keys removed when (value passed AND auth_time + 30 days passed) OR (invalid by C 1); other end
//    marks stay (removing them would bring the session back under the 30-day rule)
//  - ended device docs deleted 30 days after endedAt (register_cancelled included)
//  - endRequests deleted at issuedAt + 30 days, whatever their state
//  - drift check: traffic revisions / tags and the rules release against settings/liveRelease (read-only GCP calls
//    through an injectable inspector; without one the check is skipped and reported as such)
import { logger } from "firebase-functions/v2";
import { FieldPath } from "firebase-admin/firestore";
import { db, FieldValue, Timestamp } from "../lib/firebase";
import { raiseAlert } from "../lib/opsAlert";
import { LIMITS } from "../shared/constants";
import { SESSIONS_ENDED_MARGIN_MS } from "../lib/session";
import { STAFF_ENTRYPOINTS } from "../entrypoints";
import { pacificDate } from "../shared/time";
import { featuresRef, isActiveDevice, REMEMBER, tsMs, type DeviceDoc } from "./remember";
import { gcpLiveReleaseInspector, shortName } from "./liveReleaseInspector";

const PAGE = 300;

export interface RememberSweepReport {
  devicesExpired: number;
  keysRemoved: number;
  devicesDeleted: number;
  endRequestsDeleted: number;
  failed: number;
}

/** Devices whose last day passed and that carry no end mark yet -> expired (re-read in a transaction). */
async function expireDevices(nowMs: number, r: RememberSweepReport) {
  const now = Timestamp.fromMillis(nowMs);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  for (;;) {
    let q = db.collectionGroup("devices").where("endedAt", "==", null).where("expiresAt", "<=", now).orderBy("expiresAt").limit(PAGE);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    for (const d of page.docs) {
      try {
        const done = await db.runTransaction(async (tx) => {
          const cur = (await tx.get(d.ref)).data() as DeviceDoc | undefined;
          const exp = tsMs(cur?.expiresAt);
          if (!cur || cur.endedAt || exp === null || exp > nowMs || isActiveDevice(cur, nowMs)) return false;
          tx.update(d.ref, { endedAt: now, endReason: "expired" });
          return true;
        });
        if (done) r.devicesExpired++;
      } catch {
        r.failed++;
      }
    }
    if (page.size < PAGE) break;
    cursor = page.docs[page.docs.length - 1];
  }
}

/** Is this rememberUntil key removable (F)? */
export function removableKey(key: string, value: unknown, sessionsEndedAtMs: number | null, nowMs: number): boolean {
  const t = Number(key);
  if (!Number.isInteger(t)) return true; // never written by D1; harmless to drop
  if (sessionsEndedAtMs !== null && t * 1000 <= sessionsEndedAtMs + SESSIONS_ENDED_MARGIN_MS) return true;
  const v = tsMs(value);
  const thirtyDaysOver = (t + LIMITS.sessionMaxDays * 86400) * 1000 <= nowMs;
  return v !== null && v <= nowMs && thirtyDaysOver;
}

/** Scan every login doc (small collection) for removable keys; remove them in a transaction after re-reading. */
async function cleanKeys(nowMs: number, r: RememberSweepReport) {
  let cursor: string | null = null;
  for (;;) {
    let q = db.collection("authAccounts").orderBy(FieldPath.documentId()).select("rememberUntil", "sessionsEndedAt").limit(PAGE);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    for (const d of page.docs) {
      const map = (d.get("rememberUntil") ?? {}) as Record<string, unknown>;
      const ended = tsMs(d.get("sessionsEndedAt"));
      if (!Object.keys(map).some((k) => removableKey(k, map[k], ended, nowMs))) continue;
      try {
        r.keysRemoved += await db.runTransaction(async (tx) => {
          const cur = await tx.get(d.ref);
          const m = (cur.get("rememberUntil") ?? {}) as Record<string, unknown>;
          const e = tsMs(cur.get("sessionsEndedAt"));
          const keys = Object.keys(m).filter((k) => removableKey(k, m[k], e, nowMs));
          if (!keys.length) return 0;
          const args: unknown[] = [];
          for (const k of keys) args.push(new FieldPath("rememberUntil", k), FieldValue.delete());
          tx.update(d.ref, args[0] as FieldPath, args[1], ...args.slice(2));
          return keys.length;
        });
      } catch {
        r.failed++;
      }
    }
    if (page.size < PAGE) break;
    cursor = page.docs[page.docs.length - 1].id;
  }
}

/** Delete docs of a collection group whose `field` <= cutoff, page by page. */
async function deleteOlderThan(group: "devices" | "endRequests", field: "endedAt" | "issuedAt", cutoffMs: number): Promise<number> {
  let n = 0;
  for (;;) {
    const page = await db.collectionGroup(group).where(field, "<=", Timestamp.fromMillis(cutoffMs)).orderBy(field).limit(PAGE).get();
    if (page.empty) break;
    const b = db.batch();
    page.docs.forEach((d) => b.delete(d.ref));
    await b.commit();
    n += page.size;
    if (page.size < PAGE) break;
  }
  return n;
}

export async function runRememberSweep(nowMs = Date.now()): Promise<RememberSweepReport> {
  const r: RememberSweepReport = { devicesExpired: 0, keysRemoved: 0, devicesDeleted: 0, endRequestsDeleted: 0, failed: 0 };
  await expireDevices(nowMs, r);
  await cleanKeys(nowMs, r);
  r.devicesDeleted = await deleteOlderThan("devices", "endedAt", nowMs - REMEMBER.endedDeviceKeepDays * 86400_000);
  r.endRequestsDeleted = await deleteOlderThan("endRequests", "issuedAt", nowMs - REMEMBER.endRequestKeepDays * 86400_000);
  return r;
}

// ---------- 늦은 배포의 확인 ③ (drift check against settings/liveRelease) ----------

export interface TrafficTarget {
  revision: string;
  percent: number;
  tag?: string | null;
}

/**
 * Read-only view of what is serving right now. The production implementation needs the Cloud Run Admin API (traffic of
 * each function's service) and the Firebase Rules API (release `cloud.firestore`), with read-only roles on the runtime
 * service account (Cloud Functions Viewer, Cloud Run Viewer, Firebase Rules Viewer).
 */
export interface LiveReleaseInspector {
  /** Traffic targets of a function's Cloud Run service (every target, including tag-only ones with percent 0). */
  functionTraffic(functionName: string): Promise<TrafficTarget[]>;
  /** The ruleset name and updateTime of the `cloud.firestore` release. */
  rulesRelease(): Promise<{ ruleset: string; updateTime: string }>;
}

// Injected inspector (tests). Without one, a real project uses the read-only GCP client (liveReleaseInspector.ts);
// the emulator and demo projects have none and the check reports `skipped: "no_inspector"`.
let inspector: LiveReleaseInspector | null = null;

/** Tests inject a fake inspector here (null = back to the default). */
export function setLiveReleaseInspector(i: LiveReleaseInspector | null) {
  inspector = i;
}

function defaultInspector(): LiveReleaseInspector | null {
  if (inspector) return inspector;
  const project = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "";
  if (!project || project.startsWith("demo-") || process.env.FUNCTIONS_EMULATOR === "true" || process.env.FIRESTORE_EMULATOR_HOST) return null;
  return gcpLiveReleaseInspector(project);
}

export interface LiveReleaseDoc {
  commit: string;
  sourceTreeSha256?: string;
  revisions: Record<string, string>;
  rulesRelease: { ruleset: string; updateTime: string };
}

export interface DriftReport {
  skipped?: "no_inspector" | "no_live_release";
  mismatches: string[];
}

/** Compare the serving state with settings/liveRelease; alert (7.5 path) when they differ. */
export async function checkLiveRelease(nowMs = Date.now(), i: LiveReleaseInspector | null = defaultInspector()): Promise<DriftReport> {
  const live = (await db.doc("settings/liveRelease").get()).data() as LiveReleaseDoc | undefined;
  if (!live) {
    const opened = !!(await featuresRef().get()).get("rememberDeviceOpenedAt");
    if (opened) {
      await raiseAlert("live_release_drift", "settings/liveRelease가 없습니다 (기능을 연 뒤). deploy.sh로 다시 배포해 확인하세요.", `missing:${pacificDate(new Date(nowMs))}`);
      return { mismatches: ["live_release_missing"] };
    }
    logger.warn("liveRelease: 검증된 운영 릴리스 없음 (drift check skipped)");
    return { skipped: "no_live_release", mismatches: [] };
  }
  if (!i) return { skipped: "no_inspector", mismatches: [] };
  const mismatches: string[] = [];
  const names = new Set<string>([...STAFF_ENTRYPOINTS, ...Object.keys(live.revisions ?? {})]);
  for (const fn of names) {
    const want = shortName(live.revisions?.[fn]);
    if (!want) {
      mismatches.push(`${fn}: not in liveRelease`);
      continue;
    }
    try {
      const traffic = (await i.functionTraffic(fn)).map((t) => ({ ...t, revision: shortName(t.revision) }));
      const serving = traffic.filter((t) => t.percent > 0);
      if (serving.length !== 1 || serving[0].revision !== want || serving[0].percent !== 100) {
        mismatches.push(`${fn}: traffic ${serving.map((t) => `${t.revision}=${t.percent}%`).join(",") || "none"} != ${want}`);
      }
      const tagged = traffic.filter((t) => t.tag && t.revision !== want);
      if (tagged.length) mismatches.push(`${fn}: tagged revisions ${tagged.map((t) => t.revision).join(",")}`);
    } catch (e) {
      mismatches.push(`${fn}: unreadable (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  try {
    const rr = await i.rulesRelease();
    if (shortName(rr.ruleset) !== shortName(live.rulesRelease?.ruleset) || rr.updateTime !== live.rulesRelease?.updateTime) mismatches.push(`rules: ${rr.ruleset}@${rr.updateTime}`);
  } catch (e) {
    mismatches.push(`rules: unreadable (${e instanceof Error ? e.message : String(e)})`);
  }
  if (mismatches.length) {
    await raiseAlert("live_release_drift", `운영 릴리스가 liveRelease(${live.commit})와 다릅니다: ${mismatches.slice(0, 5).join("; ")}`, `drift:${pacificDate(new Date(nowMs))}`, {
      mismatches,
    });
  }
  return { mismatches };
}
