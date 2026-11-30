#!/usr/bin/env node
// One-time Google Cloud setup for a Firebase project of this app (design 17.3 A9/A13, P1).
// Uses the Firebase CLI login (firebase login as the project owner, tech-planning@kepc.org). Idempotent.
//
//   node scripts/infra/setup-project.cjs <projectId> <webAppId>
//
// Does: enable required APIs; create runtime service accounts (epc-fn-runtime, epc-fn-mail-send, epc-fn-mail-admin)
// and grant roles (7.2 권한 분리); create the empty GMAIL_APP_PASSWORD secret; Storage CORS for the app origins;
// a reCAPTCHA Enterprise key registered with App Check (prints the site key for web/.env.<mode>).
// Does NOT: set LINK_SIGNING_KEY or GMAIL_APP_PASSWORD values (a person does that in a terminal, 17.6).
const path = require("node:path");
const { execSync } = require("node:child_process");
const L = path.join(execSync("npm root -g").toString().trim(), "firebase-tools/lib/");
const fbAuth = require(L + "auth");
const scopes = require(L + "scopes");

const [P, APP_ID] = process.argv.slice(2);
if (!P || !APP_ID) {
  console.error("usage: node scripts/infra/setup-project.cjs <projectId> <webAppId>");
  process.exit(1);
}
const APIS = [
  "cloudfunctions.googleapis.com", "run.googleapis.com", "cloudbuild.googleapis.com", "artifactregistry.googleapis.com",
  "eventarc.googleapis.com", "pubsub.googleapis.com", "secretmanager.googleapis.com", "cloudscheduler.googleapis.com",
  "iamcredentials.googleapis.com", "iam.googleapis.com", "firebaseappcheck.googleapis.com", "recaptchaenterprise.googleapis.com",
  "identitytoolkit.googleapis.com", "firebasehosting.googleapis.com", "firebaserules.googleapis.com", "compute.googleapis.com",
  "firestore.googleapis.com", "firebasestorage.googleapis.com", "storage.googleapis.com",
];
const SAS = { "epc-fn-runtime": "EPC functions runtime", "epc-fn-mail-send": "EPC mail sending functions", "epc-fn-mail-admin": "EPC mail sender settings functions" };
const sa = (n) => `serviceAccount:${n}@${P}.iam.gserviceaccount.com`;
const BASE = ["roles/datastore.user", "roles/storage.objectAdmin", "roles/logging.logWriter", "roles/monitoring.metricWriter", "roles/eventarc.eventReceiver", "roles/run.invoker"];

let H;
async function api(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { ...H, ...(init.headers || {}) } });
  const t = await r.text();
  const d = t ? JSON.parse(t) : {};
  if (!r.ok && !(r.status === 409)) throw new Error(`${init.method || "GET"} ${url}: ${r.status} ${t.slice(0, 300)}`);
  return d;
}
async function addBindings(getUrl, setUrl, add, getIsPost) {
  const pol = await api(getUrl, getIsPost ? { method: "POST", body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }) } : {});
  pol.bindings ??= [];
  for (const [role, members] of Object.entries(add)) {
    let b = pol.bindings.find((x) => x.role === role && !x.condition);
    if (!b) pol.bindings.push((b = { role, members: [] }));
    for (const m of members) if (!b.members.includes(m)) b.members.push(m);
  }
  await api(setUrl, { method: "POST", body: JSON.stringify({ policy: pol }) });
}

(async () => {
  const acct = fbAuth.getGlobalDefaultAccount();
  const tok = (await fbAuth.getAccessToken(acct.tokens.refresh_token, [scopes.CLOUD_PLATFORM])).access_token;
  H = { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "x-goog-user-project": P };

  await api(`https://serviceusage.googleapis.com/v1/projects/${P}/services:batchEnable`, { method: "POST", body: JSON.stringify({ serviceIds: APIS }) });
  console.log("APIs enable requested");

  for (const [id, dn] of Object.entries(SAS)) {
    await api(`https://iam.googleapis.com/v1/projects/${P}/serviceAccounts`, { method: "POST", body: JSON.stringify({ accountId: id, serviceAccount: { displayName: dn } }) });
  }
  console.log("service accounts ok");

  const project = {};
  for (const n of Object.keys(SAS)) for (const r of BASE) (project[r] ??= []).push(sa(n));
  (project["roles/firebaseauth.admin"] ??= []).push(sa("epc-fn-runtime"));
  (project["roles/iam.serviceAccountTokenCreator"] ??= []).push(sa("epc-fn-runtime")); // V4 signed URLs (signBlob)
  // storage.rules reads drafts/{id}/slots/{id} with firestore.get(): the Storage service agent needs this role
  // (Firebase "cross-service rules"; design 10.3 upload slots).
  const proj = await api(`https://cloudresourcemanager.googleapis.com/v1/projects/${P}`);
  (project["roles/firebaserules.firestoreServiceAgent"] ??= []).push(`serviceAccount:service-${proj.projectNumber}@gcp-sa-firebasestorage.iam.gserviceaccount.com`);
  await addBindings(`https://cloudresourcemanager.googleapis.com/v1/projects/${P}:getIamPolicy`, `https://cloudresourcemanager.googleapis.com/v1/projects/${P}:setIamPolicy`, project, true);
  console.log("project roles ok");

  await api(`https://secretmanager.googleapis.com/v1/projects/${P}/secrets?secretId=GMAIL_APP_PASSWORD`, { method: "POST", body: JSON.stringify({ replication: { automatic: {} } }) });
  const secretRoles = {
    GMAIL_APP_PASSWORD: { "roles/secretmanager.secretAccessor": [sa("epc-fn-mail-send")], "roles/secretmanager.secretVersionAdder": [sa("epc-fn-mail-admin")] },
    LINK_SIGNING_KEY: { "roles/secretmanager.secretAccessor": Object.keys(SAS).map(sa) },
  };
  for (const [s, add] of Object.entries(secretRoles)) {
    try {
      await addBindings(`https://secretmanager.googleapis.com/v1/projects/${P}/secrets/${s}:getIamPolicy`, `https://secretmanager.googleapis.com/v1/projects/${P}/secrets/${s}:setIamPolicy`, add, false);
      console.log(`secret ${s} roles ok`);
    } catch (e) {
      console.log(`secret ${s}: skipped (${String(e.message).slice(0, 120)}) — create it first (firebase functions:secrets:set ${s}) and re-run`);
    }
  }

  const origins = [`https://${P}.web.app`, `https://${P}.firebaseapp.com`];
  await api(`https://storage.googleapis.com/storage/v1/b/${P}.firebasestorage.app?fields=cors`, {
    method: "PATCH",
    body: JSON.stringify({ cors: [{ origin: origins, method: ["GET", "HEAD"], responseHeader: ["Content-Type", "Content-Range", "Range", "Content-Disposition"], maxAgeSeconds: 3600 }] }),
  });
  console.log("storage CORS ok");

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
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
