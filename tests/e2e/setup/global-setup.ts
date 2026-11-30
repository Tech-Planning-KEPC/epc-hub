// Waits for the emulator suite to be seeded (scripts/e2e-emulators.sh writes e2eMeta/ready).
import { db, waitFor, clearRateLimits } from "../helpers/admin";

export default async function globalSetup() {
  await waitFor("emulators seeded (run scripts/e2e-emulators.sh)", async () => (await db.doc("e2eMeta/ready").get()).exists, 30_000);
  await clearRateLimits();
}
