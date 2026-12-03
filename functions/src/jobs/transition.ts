// 1.20 transition (design.md 7.5.1 F 전환 순서). Step 1 = this deploy: the new intent/task paths and nightlySweep run
// NEXT TO the legacy schedules below. They all go through the same Firestore lease/intent transactions, so running
// both never double-sends or double-moves. The old cleanup schedules are no-ops already (cleanupJobs runs their steps).
//
// TODO(1.20 F step 3) — after step 2 (dev: existing queued/retry/unknown, expired sending and unfinished moves are
// picked up by the new paths), delete in the follow-up deploy:
//   - mailWorker              (functions/src/mail/triggers.ts, export in mail/index.ts; mail/worker.runMailWorker)
//   - resumeRedirectMoves     (functions/src/claims/redirect.ts, export in claims/index.ts)
//   - cleanupAuthAccounts     (functions/src/accounts/cleanup.ts, export in accounts/index.ts)   — no-op since 1.20
//   - cleanupAnonymousUsers   (functions/src/accounts/cleanup.ts, export in accounts/index.ts)   — no-op since 1.20
//   - expireAdminSetPasswords (functions/src/accounts/adminPasswords.ts, export in accounts/index.ts) — no-op since 1.20
// and this file. `firebase deploy --only functions` then asks to delete the 5 Cloud Scheduler jobs (answer yes).
export const LEGACY_SCHEDULES_TO_REMOVE = [
  "mailWorker",
  "resumeRedirectMoves",
  "cleanupAuthAccounts",
  "cleanupAnonymousUsers",
  "expireAdminSetPasswords",
] as const;
