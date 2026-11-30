// Playwright E2E config. Needs the emulator suite: scripts/e2e-test.sh (starts it) or scripts/e2e-emulators.sh.
import { defineConfig, devices } from "@playwright/test";
import { E2E } from "./helpers/env";

export default defineConfig({
  testDir: "./specs",
  timeout: 240_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  // One worker: the scenarios share one emulator project and the finance queue.
  workers: 1,
  retries: 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  outputDir: "test-results",
  globalSetup: "./setup/global-setup.ts",
  use: {
    baseURL: E2E.webUrl,
    locale: "ko-KR",
    timezoneId: "America/Los_Angeles",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: "phone", use: { ...devices["iPhone 13"] } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
  ],
});
