#!/usr/bin/env node
// One-time Google Cloud setup for a Firebase project of this app (design 17.3 A9/A13, P1; 6.9.6; 6.9.8).
// Uses the Firebase CLI login (firebase login as the project owner). Every step is idempotent and prints what changed.
//
// Usage:
//   node scripts/infra/setup-project.cjs <projectId> <webAppId>          base setup (before the first deploy)
//   node scripts/infra/setup-project.cjs <projectId> --vertex            Vertex AI API + data caching off (re-read to verify)
//   node scripts/infra/setup-project.cjs <projectId> --bind-eventarc     after each deploy: per-service run.invoker for
//                                                                         event triggers (Eventarc) to their trigger SA only
//   node scripts/infra/setup-project.cjs <projectId> --ocr-url           after a functions deploy: read the deployed
//                                                                         ocrInfer URL (Cloud Functions v2 API) and
//                                                                         write OCR_INFER_URL into functions/.env.<projectId>;
//                                                                         when it changed, deploy functions once more
//   node scripts/infra/setup-project.cjs <projectId> <webAppId> --all    base + --vertex + --bind-eventarc
//   node scripts/infra/setup-project.cjs <projectId> --remove-project-wide [--dry-run]
//        migration step ④ of 6.9.6: remove ONLY our service accounts from the project-level roles/run.invoker and
//        roles/iam.serviceAccountTokenCreator bindings (other members stay). Run only after step ③ was verified.
//
// Base setup does: enable required APIs; create the runtime service accounts (epc-fn-runtime, epc-fn-mail-send,
// epc-fn-mail-admin, epc-fn-ocr) and grant roles (7.2 권한 분리, 6.9.6); epc-fn-runtime gets tokenCreator on its OWN
// service account only (V4 signed URLs); epc-fn-ocr gets only a custom predict role + log writing; create the empty
// GMAIL_APP_PASSWORD secret; Storage CORS; merge the uploads/ 7-day delete lifecycle rule into the default bucket;
// a reCAPTCHA Enterprise key registered with App Check (prints the site key for web/.env.<mode>).
// It no longer grants project-wide roles/run.invoker or project-wide roles/iam.serviceAccountTokenCreator.
// Scheduled functions and onRequest `invoker` (ocrInfer) are managed by the Firebase CLI at deploy; not touched here.
// Does NOT: set LINK_SIGNING_KEY or GMAIL_APP_PASSWORD values (a person does that in a terminal, 17.6).
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { execSync } = require("node:child_process");
const H = require("./iam-helpers.cjs");

const { positional, flags } = H.parseArgs(process.argv.slice(2));
const [P, APP_ID] = positional;
const KNOWN = new Set(["vertex", "bind-eventarc", "ocr-url", "signature", "signature-url", "all", "remove-project-wide", "dry-run"]);
const unknown = [...flags].filter((f) => !KNOWN.has(f));
const doRemove = flags.has("remove-project-wide");
const doAll = flags.has("all");
const doVertex = doAll || flags.has("vertex");
const doEventarc = doAll || flags.has("bind-eventarc");
const doOcrUrl = flags.has("ocr-url");
const doSignature = flags.has("signature");
const doSignatureUrl = flags.has("signature-url");
const doBase = doAll || (!doRemove && !flags.has("vertex") && !flags.has("bind-eventarc") && !doOcrUrl && !doSignature && !doSignatureUrl);
const dryRun = flags.has("dry-run");
if (!P || unknown.length || (doBase && !APP_ID) || (doRemove && (doAll || doVertex || doEventarc || doOcrUrl || doSignature || doSignatureUrl)) || (dryRun && !doRemove)) {
  console.error(
    [
      "usage:",
      "  node scripts/infra/setup-project.cjs <projectId> <webAppId> [--all]",
      "  node scripts/infra/setup-project.cjs <projectId> [--vertex] [--bind-eventarc] [--ocr-url]",
      "  node scripts/infra/setup-project.cjs epc-claims-dev [--signature] [--signature-url]",
      "  node scripts/infra/setup-project.cjs <projectId> --remove-project-wide [--dry-run]",
      unknown.length ? `unknown flag(s): ${unknown.map((f) => "--" + f).join(" ")}` : "",
    ].join("\n"),
  );
  process.exit(1);
}

const REGION = "us-west1"; // functions/src/shared/constants.ts REGION
const VERTEX_CONTROL_HOST = "us-central1-aiplatform.googleapis.com"; // cacheConfig is a project-level resource
const APIS = [
  "cloudfunctions.googleapis.com", "run.googleapis.com", "cloudbuild.googleapis.com", "artifactregistry.googleapis.com",
  "eventarc.googleapis.com", "pubsub.googleapis.com", "secretmanager.googleapis.com", "cloudscheduler.googleapis.com",
  "iamcredentials.googleapis.com", "iam.googleapis.com", "firebaseappcheck.googleapis.com", "recaptchaenterprise.googleapis.com",
  "identitytoolkit.googleapis.com", "firebasehosting.googleapis.com", "firebaserules.googleapis.com", "compute.googleapis.com",
  "firestore.googleapis.com", "firebasestorage.googleapis.com", "storage.googleapis.com", "cloudtasks.googleapis.com",
];
// Runtime accounts of the existing functions (Firestore, Storage, secrets per 7.2).
const SAS = { "epc-fn-runtime": "EPC functions runtime", "epc-fn-mail-send": "EPC mail sending functions", "epc-fn-mail-admin": "EPC mail sender settings functions" };
// ocrInfer runtime (6.9.6): predict-only custom role + log writing. No Firestore, Storage or secrets.
const OCR_SA = "epc-fn-ocr";
const OCR_SA_DISPLAY = "EPC receipt reading model caller";
const OCR_ROLE_ID = "epcOcrPredict";
const OCR_ROLE_PERMS = ["aiplatform.endpoints.predict"];
const SIGNATURE_REQUEST = "epc-fn-signature";
const SIGNATURE_AI = "epc-fn-signature-ai";
const ALL_OUR_SAS = [...Object.keys(SAS), OCR_SA, SIGNATURE_REQUEST, SIGNATURE_AI];
// Runtimes that enqueue Cloud Tasks (functions/src/lib/tasks.ts): default runtime and the mail-sending runtime.
const TASK_ENQUEUERS = ["epc-fn-runtime", "epc-fn-mail-send"];

const email = (n) => `${n}@${P}.iam.gserviceaccount.com`;
const sa = (n) => `serviceAccount:${email(n)}`;
// No roles/run.invoker here any more (6.9.6): invoker is per service, managed by the CLI or --bind-eventarc.
const BASE = ["roles/datastore.user", "roles/storage.objectAdmin", "roles/logging.logWriter", "roles/monitoring.metricWriter", "roles/eventarc.eventReceiver"];
const PROJECT_WIDE_REMOVE_ROLES = ["roles/run.invoker", "roles/iam.serviceAccountTokenCreator"];
const BUCKET = `${P}.firebasestorage.app`;
const UPLOADS_LIFECYCLE_RULE = { action: { type: "Delete" }, condition: { age: 7, matchesPrefix: ["uploads/"] } };

const CRM = `https://cloudresourcemanager.googleapis.com/v1/projects/${P}`;
const projectPolicy = { get: { url: `${CRM}:getIamPolicy`, method: "POST", body: { options: { requestedPolicyVersion: 3 } } }, set: { url: `${CRM}:setIamPolicy`, method: "POST" } };

let api;
const report = (label, changes) => console.log(changes.length ? `${label}:\n  ${changes.join("\n  ")}` : `${label}: no change`);

async function addPolicy(label, policy, add) {
  const changes = await H.updatePolicy(api, { ...policy, mutate: (cur) => H.mergeBindings(cur, add) });
  report(label, changes);
}

async function ensureServiceAccount(id, displayName) {
  const r = await api(`https://iam.googleapis.com/v1/projects/${P}/serviceAccounts`, { method: "POST", body: JSON.stringify({ accountId: id, serviceAccount: { displayName } }), allow: [409] });
  console.log(`service account ${id}: ${r.__status === 409 ? "exists" : "created"}`);
}

async function ensureCustomRole() {
  const name = `projects/${P}/roles/${OCR_ROLE_ID}`;
  const body = { roleId: OCR_ROLE_ID, role: { title: "EPC OCR predict only", description: "Vertex AI predict for ocrInfer (design 6.9.6)", includedPermissions: OCR_ROLE_PERMS, stage: "GA" } };
  const r = await api(`https://iam.googleapis.com/v1/projects/${P}/roles`, { method: "POST", body: JSON.stringify(body), allow: [409] });
  if (r.__status !== 409) return console.log(`custom role ${OCR_ROLE_ID}: created`);
  const cur = await api(`https://iam.googleapis.com/v1/${name}`);
  if (cur.deleted) throw new Error(`custom role ${name} is deleted; undelete it (gcloud iam roles undelete ${OCR_ROLE_ID} --project=${P}) and re-run`);
  const have = [...(cur.includedPermissions || [])].sort();
  if (JSON.stringify(have) === JSON.stringify([...OCR_ROLE_PERMS].sort())) return console.log(`custom role ${OCR_ROLE_ID}: no change`);
  await api(`https://iam.googleapis.com/v1/${name}?updateMask=includedPermissions`, { method: "PATCH", body: JSON.stringify({ includedPermissions: OCR_ROLE_PERMS, etag: cur.etag }) });
  console.log(`custom role ${OCR_ROLE_ID}: permissions set to ${OCR_ROLE_PERMS.join(",")} (was ${have.join(",") || "none"})`);
}

async function base() {
  await api(`https://serviceusage.googleapis.com/v1/projects/${P}/services:batchEnable`, { method: "POST", body: JSON.stringify({ serviceIds: APIS }) });
  console.log("APIs enable requested");

  for (const [id, dn] of Object.entries(SAS)) await ensureServiceAccount(id, dn);
  await ensureServiceAccount(OCR_SA, OCR_SA_DISPLAY);
  await ensureCustomRole();

  const add = {};
  for (const n of Object.keys(SAS)) for (const r of BASE) (add[r] ??= []).push(sa(n));
  (add["roles/firebaseauth.admin"] ??= []).push(sa("epc-fn-runtime"));
  // 7.5 (1.20): task-queue functions. These two runtimes enqueue (firebase-admin getFunctions().taskQueue()).
  for (const n of TASK_ENQUEUERS) (add["roles/cloudtasks.enqueuer"] ??= []).push(sa(n));
  (add["roles/logging.logWriter"] ??= []).push(sa(OCR_SA));
  (add[`projects/${P}/roles/${OCR_ROLE_ID}`] ??= []).push(sa(OCR_SA));
  // storage.rules reads Firestore docs with firestore.get(): the Storage service agent needs this role
  // (Firebase "cross-service rules"; design 10.3 upload slots).
  const proj = await api(CRM);
  (add["roles/firebaserules.firestoreServiceAgent"] ??= []).push(`serviceAccount:service-${proj.projectNumber}@gcp-sa-firebasestorage.iam.gserviceaccount.com`);
  await addPolicy("project roles", projectPolicy, add);

  // V4 signed URLs (signBlob) check the permission on the signing account itself: grant on its own SA resource only.
  const rt = `https://iam.googleapis.com/v1/projects/${P}/serviceAccounts/${email("epc-fn-runtime")}`;
  await addPolicy("epc-fn-runtime self tokenCreator", { get: { url: `${rt}:getIamPolicy`, method: "POST" }, set: { url: `${rt}:setIamPolicy`, method: "POST" } }, { "roles/iam.serviceAccountTokenCreator": [sa("epc-fn-runtime")] });

  // 7.5 (1.20): a task carries an OIDC token minted for the ENQUEUING runtime account itself, which needs actAs on
  // itself (iam.serviceAccountUser on its own SA resource only). run.invoker on the task functions is set by the
  // `invoker` option of onTaskDispatched at deploy.
  for (const n of TASK_ENQUEUERS) {
    const u = `https://iam.googleapis.com/v1/projects/${P}/serviceAccounts/${email(n)}`;
    await addPolicy(`${n} self serviceAccountUser`, { get: { url: `${u}:getIamPolicy`, method: "POST" }, set: { url: `${u}:setIamPolicy`, method: "POST" } }, { "roles/iam.serviceAccountUser": [sa(n)] });
  }

  for (const secretId of ["GMAIL_APP_PASSWORD", "ACCOUNT_DEFAULT_PASSWORD"]) {
    await api(`https://secretmanager.googleapis.com/v1/projects/${P}/secrets?secretId=${secretId}`, { method: "POST", body: JSON.stringify({ replication: { automatic: {} } }), allow: [409] });
  }
  const secretRoles = {
    GMAIL_APP_PASSWORD: { "roles/secretmanager.secretAccessor": [sa("epc-fn-mail-send")], "roles/secretmanager.secretVersionAdder": [sa("epc-fn-mail-admin")] },
    // Design 9.14.2 / 9.14.10 H: the default password lives in Secret Manager; the runtime reads a pinned version,
    // adds a new version on change and disables the previous one (secretVersionManager covers add+disable).
    ACCOUNT_DEFAULT_PASSWORD: { "roles/secretmanager.secretAccessor": [sa("epc-fn-runtime")], "roles/secretmanager.secretVersionManager": [sa("epc-fn-runtime")] },
    LINK_SIGNING_KEY: { "roles/secretmanager.secretAccessor": Object.keys(SAS).map(sa) }, // not epc-fn-ocr
  };
  for (const [s, add2] of Object.entries(secretRoles)) {
    const u = `https://secretmanager.googleapis.com/v1/projects/${P}/secrets/${s}`;
    try {
      await addPolicy(`secret ${s} roles`, { get: { url: `${u}:getIamPolicy`, method: "GET" }, set: { url: `${u}:setIamPolicy`, method: "POST" } }, add2);
    } catch (e) {
      console.log(`secret ${s}: skipped (${String(e.message).slice(0, 120)}) — create it first (firebase functions:secrets:set ${s}) and re-run`);
    }
  }

  const origins = [`https://${P}.web.app`, `https://${P}.firebaseapp.com`];
  await api(`https://storage.googleapis.com/storage/v1/b/${BUCKET}?fields=cors`, {
    method: "PATCH",
    body: JSON.stringify({ cors: [{ origin: origins, method: ["GET", "HEAD"], responseHeader: ["Content-Type", "Content-Range", "Range", "Content-Disposition"], maxAgeSeconds: 3600 }] }),
  });
  console.log("storage CORS ok");

  await lifecycle();

  const keys = await api(`https://recaptchaenterprise.googleapis.com/v1/projects/${P}/keys`);
  let key = (keys.keys || []).find((k) => k.displayName === "EPC Claims web (App Check)");
  if (!key) {
    key = await api(`https://recaptchaenterprise.googleapis.com/v1/projects/${P}/keys`, {
      method: "POST",
      body: JSON.stringify({ displayName: "EPC Claims web (App Check)", webSettings: { allowedDomains: [`${P}.web.app`, `${P}.firebaseapp.com`, "localhost"], integrationType: "SCORE" } }),
    });
  }
  const siteKey = key.name.split("/").pop();
  await api(`https://firebaseappcheck.googleapis.com/v1/projects/${P}/apps/${APP_ID}/recaptchaEnterpriseConfig?updateMask=siteKey,tokenTtl`, {
    method: "PATCH",
    body: JSON.stringify({ siteKey, tokenTtl: "3600s" }),
  });
  console.log(`App Check reCAPTCHA Enterprise site key: ${siteKey}  (put in web/.env.<mode> as VITE_RECAPTCHA_SITE_KEY)`);
}

// 6.9.8: merge (never replace) the uploads/ 7-day delete rule into the default bucket, then re-read to verify.
async function lifecycle() {
  const u = `https://storage.googleapis.com/storage/v1/b/${BUCKET}`;
  const cur = await api(`${u}?fields=lifecycle`);
  const { lifecycle: next, changed } = H.mergeLifecycleRule(cur.lifecycle, UPLOADS_LIFECYCLE_RULE);
  if (changed) await api(`${u}?fields=lifecycle`, { method: "PATCH", body: JSON.stringify({ lifecycle: next }) });
  const after = await api(`${u}?fields=lifecycle`);
  if (!H.hasLifecycleRule(after.lifecycle, UPLOADS_LIFECYCLE_RULE)) throw new Error("bucket lifecycle verify failed: uploads/ rule missing after update");
  const before = (cur.lifecycle && cur.lifecycle.rule) || [];
  const now = (after.lifecycle && after.lifecycle.rule) || [];
  if (now.length < before.length) throw new Error(`bucket lifecycle verify failed: rule count dropped ${before.length} -> ${now.length}`);
  console.log(`bucket lifecycle: ${changed ? "uploads/ 7-day delete rule added" : "no change"} (verified, ${now.length} rule(s))`);
}

// 6.9.6 / 17 A9: Vertex AI API and project data caching off.
async function vertex() {
  const op = await api(`https://serviceusage.googleapis.com/v1/projects/${P}/services/aiplatform.googleapis.com:enable`, { method: "POST", body: "{}" });
  if (op.name && !op.done) await H.waitOperation(api, `https://serviceusage.googleapis.com/v1/${op.name}`);
  console.log("aiplatform.googleapis.com enabled");

  const cc = `https://${VERTEX_CONTROL_HOST}/v1/projects/${P}/cacheConfig`;
  const cur = await api(cc, { allow: [404] }); // treated as not disabled when unset
  if (cur.disableCache === true) {
    console.log("Vertex AI cacheConfig: no change (disableCache true)");
  } else {
    const lro = await api(cc, { method: "PATCH", body: JSON.stringify({ name: `projects/${P}/cacheConfig`, disableCache: true }) });
    if (lro.name && !lro.done) await H.waitOperation(api, `https://${VERTEX_CONTROL_HOST}/v1/${lro.name}`);
    else if (lro.error) throw new Error(`cacheConfig update failed: ${JSON.stringify(lro.error).slice(0, 300)}`);
    const after = await api(cc);
    if (after.disableCache !== true) throw new Error("Vertex AI cacheConfig verify failed: disableCache is not true");
    console.log("Vertex AI cacheConfig: disableCache set to true (verified)");
  }
}

// 6.9.6 call-type table, Firestore triggers row: after deploy, grant run.invoker on each event-triggered function's
// Cloud Run service to that trigger's actual service account only.
async function bindEventarc() {
  const fns = [];
  let pageToken = "";
  do {
    const r = await api(`https://cloudfunctions.googleapis.com/v2/projects/${P}/locations/${REGION}/functions?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    fns.push(...(r.functions || []));
    pageToken = r.nextPageToken || "";
  } while (pageToken);
  const { targets, skipped } = H.eventarcTargets(fns);
  console.log(`functions in ${REGION}: ${fns.length}, event-triggered: ${targets.length + skipped.length}`);
  for (const s of skipped) console.log(`  WARN ${s.name}: skipped (${s.reason}) — check the trigger and re-run`);
  for (const t of targets) {
    const u = `https://run.googleapis.com/v2/${t.service}`;
    await addPolicy(`run.invoker ${t.name}`, { get: { url: `${u}:getIamPolicy`, method: "GET" }, set: { url: `${u}:setIamPolicy`, method: "POST" } }, { "roles/run.invoker": [t.member] });
  }
  if (skipped.length) process.exitCode = 2;
}

// 6.9.4 배포: suggestReceiptFields calls ocrInfer's real run.app URL (OCR_INFER_URL, also the ID-token audience).
// The URL exists only after the first functions deploy, so this reads it from the Cloud Functions v2 API and writes
// it into functions/.env.<projectId>. When the value changed, functions must be deployed once more to pick it up
// (until then suggestReceiptFields refuses early, before any quota is reserved). Exit code 3 = changed.
async function ocrUrl() {
  const fn = await api(`https://cloudfunctions.googleapis.com/v2/projects/${P}/locations/${REGION}/functions/ocrInfer`, { allow: [404] });
  const uri = fn.__status === 404 ? "" : H.functionUri(fn);
  if (!uri) {
    console.log(`WARN ocrInfer not found in ${REGION} (deploy functions first); OCR_INFER_URL not written`);
    process.exitCode = 2;
    return;
  }
  const file = path.join(__dirname, "..", "..", "functions", `.env.${P}`);
  const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const { text, changed, before } = H.setEnvLine(cur, "OCR_INFER_URL", uri);
  if (!changed) return console.log(`OCR_INFER_URL: no change (${uri})`);
  fs.writeFileSync(file, text);
  console.log(`OCR_INFER_URL: ${before ? `${before} -> ` : ""}${uri} written to ${path.relative(process.cwd(), file)}`);
  console.log("NOTE: deploy functions once more so suggestReceiptFields picks it up (scripts/deploy.sh <alias> --only functions)");
  process.exitCode = 3;
}

async function signatureInfra() {
  if (P !== "epc-claims-dev") throw new Error("Signature preview setup targets only epc-claims-dev.");
  await ensureServiceAccount(SIGNATURE_REQUEST, "EPC signature extraction request");
  await ensureServiceAccount(SIGNATURE_AI, "EPC signature location model");
  await ensureCustomRole();
  await addPolicy("signature runtimes", projectPolicy, {
    "roles/datastore.user": [sa(SIGNATURE_REQUEST)],
    "roles/logging.logWriter": [sa(SIGNATURE_REQUEST), sa(SIGNATURE_AI)],
    "roles/firebaseappcheck.tokenVerifier": [sa(SIGNATURE_REQUEST)],
    [`projects/${P}/roles/${OCR_ROLE_ID}`]: [sa(SIGNATURE_AI)],
  });
  const call = `https://iam.googleapis.com/v1/projects/${P}/serviceAccounts/${email(SIGNATURE_REQUEST)}`;
  await addPolicy("signature caller self tokenCreator", {
    get: { url: `${call}:getIamPolicy`, method: "POST" },
    set: { url: `${call}:setIamPolicy`, method: "POST" },
  }, { "roles/iam.serviceAccountTokenCreator": [sa(SIGNATURE_REQUEST)] });

  const name = `${P}-signature-ledger`;
  const retentionSeconds = 90 * 86_400;
  const uri = `https://storage.googleapis.com/storage/v1/b/${name}`;
  await api(`https://storage.googleapis.com/storage/v1/b?project=${P}`, {
    method: "POST",
    allow: [409],
    body: JSON.stringify({
      name, location: REGION.toUpperCase(),
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" },
      retentionPolicy: { retentionPeriod: retentionSeconds },
    }),
  });
  const configured = await api(uri);
  if (configured.location !== REGION.toUpperCase() ||
      !configured.iamConfiguration?.uniformBucketLevelAccess?.enabled ||
      configured.iamConfiguration?.publicAccessPrevention !== "enforced" ||
      Number(configured.retentionPolicy?.retentionPeriod) < retentionSeconds) {
    throw new Error("Signature ledger bucket access or retention settings differ from the development configuration.");
  }
  const policyUri = `${uri}/iam?optionsRequestedPolicyVersion=3`;
  const { policy, changes } = H.mergeBindings(await api(policyUri), {
    "roles/storage.objectCreator": [sa("epc-fn-runtime")],
  });
  if (changes.length) {
    if (policy.bindings.some((binding) => binding.condition)) policy.version = 3;
    delete policy.__status;
    await api(`${uri}/iam`, { method: "PUT", body: JSON.stringify(policy) });
  }
  report("signature ledger writer", changes);
  console.log("Signature ledger development bucket verified. Production retention lock requires its own operating decision.");
}

async function signatureUrl() {
  if (P !== "epc-claims-dev") throw new Error("Signature preview setup targets only epc-claims-dev.");
  const p = await api(`https://cloudfunctions.googleapis.com/v2/projects/${P}/locations/${REGION}/functions/signatureInfer`);
  const url = p.serviceConfig?.uri;
  if (!url || !/^https:\/\/[a-z0-9-]+\.a\.run\.app$/.test(url)) throw new Error("Signature inference service URL missing or invalid.");
  const file = path.resolve(__dirname, "../..", "functions", `.env.${P}`);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const { text, changed } = H.setEnvLine(current, "SIGNATURE_INFER_URL", url);
  if (changed) fs.writeFileSync(file, text);
  console.log(changed ? "Signature inference URL saved. Redeploy extraction function." : "Signature inference URL already configured.");
}

// 6.9.6 migration step ④: remove only our accounts from project-wide run.invoker / tokenCreator bindings.
async function removeProjectWide() {
  const members = ALL_OUR_SAS.map(sa);
  const changes = await H.updatePolicy(api, { ...projectPolicy, dryRun, mutate: (cur) => H.removeMembers(cur, PROJECT_WIDE_REMOVE_ROLES, members) });
  report(`project-wide bindings${dryRun ? " (dry run, nothing changed)" : ""}`, changes);
}

(async () => {
  const L = path.join(execSync("npm root -g").toString().trim(), "firebase-tools/lib/");
  const fbAuth = require(L + "auth");
  const scopes = require(L + "scopes");
  const acct = fbAuth.getGlobalDefaultAccount();
  const tok = (await fbAuth.getAccessToken(acct.tokens.refresh_token, [scopes.CLOUD_PLATFORM])).access_token;
  api = H.makeApi(fetch, { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "x-goog-user-project": P });

  if (doRemove) return removeProjectWide();
  if (doBase) await base();
  if (doVertex) await vertex();
  if (doEventarc) await bindEventarc();
  if (doOcrUrl) await ocrUrl();
  if (doSignature) await signatureInfra();
  if (doSignatureUrl) await signatureUrl();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
