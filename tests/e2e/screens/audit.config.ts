// Layout audit (design 8.3.6 점검 도구). Needs the emulator suite: scripts/e2e-audit.sh starts it and runs this;
// with emulators already running: npm run audit -w tests/e2e   (report + screenshots in $AUDIT, default
// tests/e2e/test-results-audit). Fails on any layout violation or any promised project/screen not reached.
// Every project names its engine explicitly (device presets carry a default engine, e.g. iPhone 13 → WebKit).
import { defineConfig, devices, type Project } from "@playwright/test";
import { E2E } from "../helpers/env";
import { AUDIT_PROJECTS, OUT } from "./audit-lib";

const deviceFor = (engine: string, width: number) =>
  engine === "webkit"
    ? width < 640 ? devices["iPhone 13"] : devices["iPad (gen 7)"]
    : width < 640 ? devices["Pixel 7"] : devices["Desktop Chrome"];

const auditProjects: Project[] = Object.entries(AUDIT_PROJECTS).map(([name, m]) => ({
  name,
  testMatch: "audit.spec.ts",
  dependencies: ["audit-seed"],
  metadata: m,
  use: {
    // The 320px reflow run is a desktop browser at 320 CSS px (WCAG reflow), not a phone.
    ...(m.reflow ? devices["Desktop Chrome"] : deviceFor(m.engine, m.width)),
    browserName: m.engine,
    viewport: { width: m.width, height: m.height },
  },
}));

export default defineConfig({
  testDir: ".",
  timeout: 1_800_000,
  expect: { timeout: 30_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"]],
  outputDir: `${OUT}/playwright`,
  globalSetup: "./audit.setup.ts",
  globalTeardown: "./audit.teardown.ts",
  use: { baseURL: E2E.webUrl, locale: "ko-KR", timezoneId: "America/Los_Angeles", actionTimeout: 20_000, navigationTimeout: 30_000 },
  projects: [
    { name: "audit-seed", testMatch: "audit.seed.ts", use: { ...devices["Desktop Chrome"], browserName: "chromium", viewport: { width: 1280, height: 800 } } },
    ...auditProjects,
  ],
});
