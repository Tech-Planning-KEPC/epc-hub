// Smoke tests against a DEPLOYED project (design 17.3 A12). Run:
//   E2E_REMOTE_PROJECT=epc-claims-dev npx playwright test -c playwright.remote.config.ts
// Needs `gcloud auth application-default login` (Admin SDK reads results). Creates real test claims in that
// project (claimant emails *@example.com, marked in the merchant name "E2E"). Never run against production.
import { defineConfig, devices } from "@playwright/test";
import "./helpers/env";
import { E2E } from "./helpers/env";

if (!E2E.remote) throw new Error("set E2E_REMOTE_PROJECT");
if (/prod/.test(E2E.project)) throw new Error("remote smoke tests must not run against production");

export default defineConfig({
  testDir: "./remote",
  timeout: 300_000,
  expect: { timeout: 45_000 }, // cold starts of deployed functions
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: E2E.webUrl, trace: "retain-on-failure" },
  projects: [
    { name: "phone", use: { ...devices["iPhone 13"] } },
    { name: "desktop", use: { browserName: "chromium", viewport: { width: 1280, height: 800 } } },
  ],
});
