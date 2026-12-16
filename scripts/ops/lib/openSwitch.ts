// Core of scripts/open-remember-device (design 9.10.2 F 3): the ONLY way to set settings/features.rememberDevice to
// "on". Under the ops lock: liveRelease must exist, the read-only live check against it must pass, then the switch is
// written in a fenced transaction (so no deploy can slip between the check and the write).
import type { FirestoreClient } from "./firestore.ts";
import type { Gcp } from "./gcp.ts";
import { MIN_SESSION_JUDGMENT_VERSION } from "./config.ts";
import { decodeLiveRelease, liveCheck, type VerifiedRelease } from "./liveCheck.ts";
import { LIVE_RELEASE_PATH, LockBusy, LostOwnership, OpsSession, randomOwner } from "./lockStore.ts";
import { recoverToHeld } from "./recovery.ts";
import { MINUTE, type Clock } from "./time.ts";

export interface OpenDeps {
  gcp: Gcp;
  fs: FirestoreClient;
  clock: Clock;
  log: (s: string) => void;
  owner?: string;
  recoveryMaxWaitMs?: number;
}

export interface OpenPlan {
  project: string;
  region: string;
  commit: string;
  record: VerifiedRelease;
  staff: string[];
  others: string[];
  /** dev project only: skip the liveRelease requirement (dev deploys normally run without the lock). */
  devSkipLive: boolean;
}

export type OpenOutcome =
  | { kind: "ok"; firstOpen: boolean }
  | { kind: "busy"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "lost"; reason: string }
  | { kind: "recovery_pending"; reason: string };

export async function openRememberDevice(d: OpenDeps, p: OpenPlan): Promise<OpenOutcome> {
  const session = new OpsSession({ fs: d.fs, clock: d.clock, owner: d.owner ?? randomOwner(), command: "open-remember-device", log: d.log });
  try {
    const got = await session.acquire();
    session.startAutoRenew((e) => d.log(`WARN: lease renewal failed: ${e.message}`));
    if (got.state === "recovering") {
      try {
        await recoverToHeld(session, { gcp: d.gcp, clock: d.clock, project: p.project, region: p.region, functions: [...new Set([...p.staff, ...p.others])], log: d.log }, d.recoveryMaxWaitMs ?? 3 * 60 * MINUTE);
      } catch (e) {
        session.stopAutoRenew();
        if (e instanceof LostOwnership) return { kind: "lost", reason: e.message };
        return { kind: "recovery_pending", reason: (e as Error).message };
      }
    }
  } catch (e) {
    session.stopAutoRenew();
    if (e instanceof LockBusy) return { kind: "busy", reason: e.message };
    throw e;
  }
  try {
    if (!p.devSkipLive) {
      const lr = decodeLiveRelease(await d.fs.get(LIVE_RELEASE_PATH));
      if (!lr) {
        await session.release();
        return { kind: "refused", reason: "검증된 운영 릴리스 없음 (settings/liveRelease missing); the switch stays as it is" };
      }
      const r = await liveCheck({ gcp: d.gcp, project: p.project, region: p.region, commit: p.commit, record: p.record, staff: p.staff, others: p.others, floor: MIN_SESSION_JUDGMENT_VERSION, mode: "liveRelease", liveRelease: lr, log: d.log });
      if (!r.ok) {
        await session.release();
        return { kind: "refused", reason: `verify-live-judgment failed:\n  ${r.problems.join("\n  ")}` };
      }
    }
    const { firstOpen } = await session.writeSwitchOn();
    await session.release();
    return { kind: "ok", firstOpen };
  } catch (e) {
    session.stopAutoRenew();
    if (e instanceof LostOwnership) return { kind: "lost", reason: e.message };
    try {
      await session.release();
    } catch {
      /* lock stays; its lease ends and the next command recovers it */
    }
    throw e;
  }
}
