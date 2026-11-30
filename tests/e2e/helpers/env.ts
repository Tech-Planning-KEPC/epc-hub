// Mirrors scripts/e2e-env.sh. Also sets the Admin SDK emulator env for this (test) process.
// E2E_REMOTE_PROJECT=<projectId> targets a deployed project instead (remote smoke tests, Application Default
// Credentials for the Admin SDK, no emulators).
const remote = process.env.E2E_REMOTE_PROJECT;
const base = Number(process.env.E2E_BASE ?? 21000);
export const E2E = {
  remote: !!remote,
  project: remote ?? process.env.E2E_PROJECT ?? "demo-epc-e2e",
  webUrl: remote ? `https://${remote}.web.app` : `http://127.0.0.1:${base + 10}`,
  firestore: `127.0.0.1:${base + 2}`,
  auth: `127.0.0.1:${base + 1}`,
  storage: `127.0.0.1:${base + 4}`,
  linkKey: process.env.E2E_LINK_SIGNING_KEY ?? "e2e-link-signing-key-not-secret",
};

if (!E2E.remote) {
  process.env.FIRESTORE_EMULATOR_HOST = E2E.firestore;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = E2E.auth;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = E2E.storage;
  process.env.LINK_SIGNING_KEY = E2E.linkKey;
  process.env.METADATA_SERVER_DETECTION = "none";
}
process.env.GCLOUD_PROJECT = E2E.project;
process.env.GOOGLE_CLOUD_PROJECT = E2E.project;
process.env.APP_BASE_URL = E2E.webUrl;
