// Screenshot capture for the user guide deck (not a test suite). Run: scripts/e2e-emulators.sh, then
// npx playwright test -c tests/e2e/screens/screens.config.ts
import { defineConfig, devices } from "@playwright/test";
import { E2E } from "../helpers/env";

export default defineConfig({
  testDir: ".",
  timeout: 300_000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [["list"]],
  outputDir: "../test-results-screens",
  globalSetup: "../setup/global-setup.ts",
  use: { baseURL: E2E.webUrl, locale: "ko-KR", timezoneId: "America/Los_Angeles", actionTimeout: 20_000 },
  projects: [{ name: "phone", use: { ...devices["iPhone 13"] } }],
});
