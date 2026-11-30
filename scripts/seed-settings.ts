// Create the initial settings documents if they are missing (design.md 5.9, 6.7, 9.9, 17.3 A11·P5).
//
// Usage (Node 22.18+ runs .ts directly):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/seed-settings.ts --project demo-epc
//   node scripts/seed-settings.ts --project epc-claims-dev [--app-base-url https://epc-claims-dev.web.app]
//   GOOGLE_CLOUD_PROJECT=epc-claims-dev node scripts/seed-settings.ts
// Options:
//   --app-base-url <url>  value for settings/app.appBaseUrl (default: empty = functions use
//                         APP_BASE_URL or https://<project>.web.app)
//   --dry-run             print what would be created, write nothing
//
// Writes, each ONLY if the document does not exist (never overwrites live values):
//   settings/app     defaults (same values as functions/src/lib/settings.ts APP_SETTINGS_DEFAULTS)
//   roles/finance    { activeAccounts: 0, openWork: 0 }   (6.7 재정부 역할의 직렬화)
//   settings/admins  { active: [] }                       (9.9 마지막 관리자 보호; bootstrap-admin adds the first)
//                    An existing doc whose `active` is not an array is repaired to []; a real list is never touched.
//   settings/mail    { version: 0, active: null, pending: null, previous: null }  (7.2; the operator fills
//                    `active` at G3 with scripts/init-mail-sender.ts; the admin flow needs a working sender)
// Real projects use Application Default Credentials (`gcloud auth application-default login`).
import { pathToFileURL } from "node:url";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { argValue, initAdmin } from "./seed-codes.ts";

/** Keep in sync with APP_SETTINGS_DEFAULTS (a test compares them). */
export const SETTINGS_APP_DEFAULTS = {
  churchName: "임마누엘장로교회",
  timeZone: "America/Los_Angeles",
  deposit: { firstReminderDays: 7, everyDays: 3, blockAfterDays: 30 },
  initialLoginDays: 14,
  opsEmail: "tech-planning@kepc.org",
  appBaseUrl: "",
};

export function initialDocs(appBaseUrl = ""): Record<string, Record<string, unknown>> {
  return {
    "settings/app": { ...SETTINGS_APP_DEFAULTS, appBaseUrl },
    "roles/finance": { activeAccounts: 0, openWork: 0 },
    "settings/admins": { active: [] },
    "settings/mail": { version: 0, active: null, pending: null, previous: null },
  };
}

/** Exact-shape docs: written without createdAt so readers see exactly the documented fields. */
const EXACT_SHAPE = new Set(["settings/admins", "settings/mail"]);

export async function seedSettings(db: Firestore, opts: { appBaseUrl?: string; dryRun?: boolean } = {}) {
  const docs = initialDocs(opts.appBaseUrl ?? "");
  const created: string[] = [];
  const kept: string[] = [];
  const repaired: string[] = [];
  // One transaction: "create if missing" without racing another run.
  await db.runTransaction(async (tx) => {
    created.length = 0;
    kept.length = 0;
    repaired.length = 0;
    const paths = Object.keys(docs);
    const snaps = await Promise.all(paths.map((p) => tx.get(db.doc(p))));
    snaps.forEach((snap, i) => {
      const path = paths[i];
      if (snap.exists) {
        if (path === "settings/admins" && !Array.isArray(snap.get("active"))) {
          repaired.push(path);
          if (!opts.dryRun) tx.set(snap.ref, { active: [] }, { merge: true });
          return;
        }
        kept.push(path);
        return;
      }
      created.push(path);
      if (!opts.dryRun) {
        tx.create(snap.ref, EXACT_SHAPE.has(path) ? docs[path] : { ...docs[path], createdAt: FieldValue.serverTimestamp() });
      }
    });
  });
  return { created, kept, repaired };
}

async function main() {
  const args = process.argv.slice(2);
  const db = initAdmin(args);
  const dryRun = args.includes("--dry-run");
  const r = await seedSettings(db, { appBaseUrl: argValue(args, "--app-base-url"), dryRun });
  console.log(`${dryRun ? "[dry run] " : ""}created: ${r.created.join(", ") || "(none)"}; repaired: ${r.repaired.join(", ") || "(none)"}; already present: ${r.kept.join(", ") || "(none)"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
