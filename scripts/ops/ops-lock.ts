// scripts/ops-lock: inspect or manually release settings/opsLock (design 9.10.2 F, 13장).
//
//   scripts/ops-lock show    --project <id>
//   scripts/ops-lock release --project <id> --owner <owner>
//
// release never frees the lock outright: after a person has checked that the owner's run is really gone, it turns
// the lock into `recovering` without an owner and deadline = max(grantExpiresAt, leaseUntil + 8 min) + 7 min
// (= leaseUntil + 15 min for a normal lock). The next command waits for that deadline and the external checks.
import { assertProjectId } from "./lib/config.ts";
import type { FirestoreClient } from "./lib/firestore.ts";
import { realGcp } from "./lib/gcp.ts";
import { manualRelease } from "./lib/lock.ts";
import { decodeLock, encodeLock, LOCK_PATH } from "./lib/lockStore.ts";
import { isMain, parseArgs, ROOT, str } from "./lib/repo.ts";

export async function releaseLock(fs: FirestoreClient, owner: string): Promise<{ ok: true; deadline: number } | { ok: false; reason: string }> {
  const { result } = await fs.runTransaction(async (tx) => {
    const cur = decodeLock(await tx.get(LOCK_PATH));
    const r = manualRelease(cur, owner);
    if (!r.ok) return r;
    // releasedAt gets only the REQUEST_TIME transform: a value (even null) plus a transform on one field is rejected.
    tx.set(LOCK_PATH, { ...encodeLock(r.next), releasedOwner: owner }, { serverTimeFields: ["releasedAt"] });
    return { ok: true as const, deadline: r.next.deadline as number };
  });
  return result;
}

const iso = (n: number | null) => (n == null ? "-" : new Date(n).toISOString());

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const project = str(args.project) ?? "";
  assertProjectId(project);
  const fs = realGcp(ROOT, project).firestore(project);
  if (cmd === "show") {
    const l = decodeLock(await fs.get(LOCK_PATH));
    if (!l) process.stdout.write("no ops lock\n");
    else {
      process.stdout.write(
        [
          `owner          ${l.owner || "(released)"}`,
          `command        ${l.command}`,
          `state          ${l.state}`,
          `leaseUntil     ${iso(l.leaseUntil)}`,
          `deadline       ${iso(l.deadline)}`,
          `grantExpiresAt ${iso(l.grantExpiresAt)}`,
          `operations     ${l.operations.join(", ") || "-"}`,
          `failure        ${l.failure ? `${l.failure.cause} (settled: ${l.failure.settled}, at ${iso(l.failure.at)}, checkStartedAt ${iso(l.failure.checkStartedAt)})` : "-"}`,
        ].join("\n") + "\n",
      );
    }
    return 0;
  }
  if (cmd === "release") {
    const owner = str(args.owner) ?? "";
    const r = await releaseLock(fs, owner);
    if (!r.ok) {
      process.stderr.write(`refused: ${r.reason}\n`);
      return 1;
    }
    process.stdout.write(`lock is now recovering (no owner); the next command waits until ${iso(r.deadline)} and the external checks\n`);
    return 0;
  }
  process.stderr.write("usage: scripts/ops-lock show --project <id> | release --project <id> --owner <owner>\n");
  return 1;
}

if (isMain(import.meta.url)) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      process.stderr.write(`ERROR: ${(e as Error).message}\n`);
      process.exit(1);
    },
  );
}
