// Create the initial settings documents if they are missing (design.md 5.9, 6.7, 9.9, 17.3 A11·P5).
//
// Usage (Node 22.18+ runs .ts directly):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/seed-settings.ts --project demo-epc
//   node scripts/seed-settings.ts --project epc-claims-dev [--app-base-url https://epc-claims-dev.web.app]
//   GOOGLE_CLOUD_PROJECT=epc-claims-dev node scripts/seed-settings.ts
// Options:
//   --app-base-url <url>  value for settings/app.appBaseUrl (default: empty = functions use
//                         APP_BASE_URL or https://<project>.web.app)
//   --registration-mode <dev_open|enforce>
//                         settings/registration.mode (9.2 운영 차단). Default: dev_open on the emulator and on
//                         projects named *-dev / demo-*; any other project needs the flag (production: enforce).
//                         Without it settings/registration is not created and registration stays STOPPED.
//   --ocr-model <id>      change settings/ocr.model (6.9.9: the operator changes the model here, not the admin
//                         screen). Must be in functions/src/ocr/constants.ts OCR_ALLOWED_MODELS.
//   --ocr-prompt-version <v>
//                         change settings/ocr.promptVersion (must be in OCR_PROMPT_VERSIONS).
//   --ocr-consent-mode <implicit|explicit>
//                         change settings/ocr.consentMode (6.9.1, 1.14; operator-only, the admin screen cannot).
//                         implicit (default) = no per-draft consent switch; explicit = the 1.13 consent flow.
//                         All three run the SAME code as the functions (functions/lib/ocr/operator.js; build first:
//                         npm run build -w functions): one transaction reads the current doc, applies the shared
//                         generation rule (applyOcrSettingsChange: +1 only on a real change, never down) and writes
//                         an audit record (action ocr.settings.operator). Needs --operator <email> or OPERATOR_EMAIL.
//   --dry-run             print what would be created / changed, write nothing
//
// Writes, each ONLY if the document does not exist (never overwrites live values):
//   settings/app     defaults (same values as functions/src/lib/settings.ts APP_SETTINGS_DEFAULTS)
//   roles/finance    { activeAccounts: 0, openWork: 0 }   (6.7 재정부 역할의 직렬화)
//   settings/admins  { active: [] }                       (9.9 마지막 관리자 보호; bootstrap-admin adds the first)
//                    An existing doc whose `active` is not an array is repaired to []; a real list is never touched.
//   settings/registration { mode }                        (9.2; missing = registration stopped)
//   settings/mail    { version: 0, active: null, pending: null, previous: null }  (7.2; the operator fills
//                    `active` at G3 with scripts/init-mail-sender.ts; the admin flow needs a working sender)
//   settings/ocr     { enabled: false, consentMode: "implicit", dailyLimit: 300, monthlyLimit: 3000, model,
//                      promptVersion, generation: 1 }
//                    (6.9.9; seedOcrSettings). Only created when missing: a rerun never resets or rewrites the
//                    settings generation (only a real change moves it, by the 6.9.9 rule: the admin function for
//                    on/off and limits, --ocr-model / --ocr-prompt-version / --ocr-consent-mode here for the model,
//                    prompt version and consent mode).
// Real projects use Application Default Credentials (`gcloud auth application-default login`).
import { pathToFileURL } from "node:url";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { argValue, initAdmin } from "./seed-codes.ts";
import { loadFunctionsModule, operatorOf, parseArgs } from "./accounts-cli.ts";

/** Keep in sync with APP_SETTINGS_DEFAULTS (a test compares them). */
export const SETTINGS_APP_DEFAULTS = {
  churchName: "임마누엘장로교회",
  timeZone: "America/Los_Angeles",
  deposit: { firstReminderDays: 7, everyDays: 3, blockAfterDays: 30 },
  initialLoginDays: 14,
  opsEmail: "tech-planning@kepc.org",
  appBaseUrl: "",
};

/** Keep in sync with functions/src/ocr/settings.ts OCR_SETTINGS_DEFAULTS (a test compares them). */
export const OCR_SETTINGS_DEFAULTS = {
  enabled: false,
  consentMode: "implicit",
  dailyLimit: 300,
  monthlyLimit: 3000,
  model: "gemini-3.1-flash-lite",
  promptVersion: "ocr-prompt-v1",
  generation: 1,
};

/**
 * settings/ocr (6.9.9): create disabled defaults only if missing. An existing doc is never touched, so reinstalling
 * never moves the settings generation back (or forward).
 */
export async function seedOcrSettings(db: Firestore, opts: { dryRun?: boolean } = {}): Promise<{ created: boolean }> {
  return db.runTransaction(async (tx) => {
    const ref = db.doc("settings/ocr");
    if ((await tx.get(ref)).exists) return { created: false };
    if (!opts.dryRun) tx.create(ref, { ...OCR_SETTINGS_DEFAULTS, createdAt: FieldValue.serverTimestamp() });
    return { created: true };
  });
}

export type RegistrationModeArg = "dev_open" | "enforce";

export function initialDocs(appBaseUrl = "", registrationMode?: RegistrationModeArg): Record<string, Record<string, unknown>> {
  return {
    "settings/app": { ...SETTINGS_APP_DEFAULTS, appBaseUrl },
    "roles/finance": { activeAccounts: 0, openWork: 0 },
    "settings/admins": { active: [] },
    "settings/mail": { version: 0, active: null, pending: null, previous: null },
    ...(registrationMode ? { "settings/registration": { mode: registrationMode } } : {}),
  };
}

/** Default registration mode for a project: dev_open only for the emulator / dev / demo projects. */
export function defaultRegistrationMode(project: string, emulator: boolean): RegistrationModeArg | undefined {
  if (emulator || /^demo-/.test(project) || /-dev$/.test(project)) return "dev_open";
  return undefined;
}

/** Exact-shape docs: written without createdAt so readers see exactly the documented fields. */
const EXACT_SHAPE = new Set(["settings/admins", "settings/mail"]);

export async function seedSettings(db: Firestore, opts: { appBaseUrl?: string; dryRun?: boolean; registrationMode?: RegistrationModeArg } = {}) {
  const docs = initialDocs(opts.appBaseUrl ?? "", opts.registrationMode);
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
  const model = argValue(args, "--ocr-model");
  const promptVersion = argValue(args, "--ocr-prompt-version");
  const consentMode = argValue(args, "--ocr-consent-mode");
  if (consentMode !== undefined && consentMode !== "implicit" && consentMode !== "explicit") throw new Error("--ocr-consent-mode must be implicit or explicit");
  const wantsModel = model !== undefined || promptVersion !== undefined || consentMode !== undefined;
  // Validate the operator and load the functions code (its Firestore settings) BEFORE this script touches Firestore.
  const operator = wantsModel ? operatorOf(parseArgs(args)) : "";
  const opProject = argValue(args, "--project") ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  const ocrOp = wantsModel && opProject ? loadFunctionsModule(opProject, "ocr/operator.js") : null;
  const db = initAdmin(args);
  const dryRun = args.includes("--dry-run");
  const modeArg = argValue(args, "--registration-mode");
  if (modeArg && modeArg !== "dev_open" && modeArg !== "enforce") throw new Error("--registration-mode must be dev_open or enforce");
  const project = argValue(args, "--project") ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT ?? "";
  const registrationMode = (modeArg as RegistrationModeArg | undefined) ?? defaultRegistrationMode(project, !!process.env.FIRESTORE_EMULATOR_HOST);
  if (!registrationMode) console.warn("settings/registration not seeded (pass --registration-mode enforce|dev_open); registration stays stopped until it is set.");
  const r = await seedSettings(db, { appBaseUrl: argValue(args, "--app-base-url"), dryRun, registrationMode });
  const ocr = await seedOcrSettings(db, { dryRun });
  if (ocr.created) r.created.push("settings/ocr");
  else r.kept.push("settings/ocr");
  console.log(`${dryRun ? "[dry run] " : ""}created: ${r.created.join(", ") || "(none)"}; repaired: ${r.repaired.join(", ") || "(none)"}; already present: ${r.kept.join(", ") || "(none)"}`);
  if (ocrOp) {
    if (dryRun && ocr.created) {
      console.log("[dry run] settings/ocr does not exist yet; run without --dry-run first, then change the model / consent mode.");
      return;
    }
    const c = await ocrOp.operatorSetOcrModel({ model, promptVersion, consentMode, operator, dryRun });
    console.log(
      c.changed.length
        ? `${dryRun ? "[dry run] " : ""}settings/ocr ${c.changed.join(", ")}: model ${c.before.model} -> ${c.after.model}, prompt ${c.before.promptVersion} -> ${c.after.promptVersion}, consent mode ${c.before.consentMode} -> ${c.after.consentMode}, generation ${c.before.generation} -> ${c.after.generation}`
        : "settings/ocr model / prompt version / consent mode: no change (generation kept)",
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
