// Local User Timing entries contain only fixed stage names and elapsed times.
const entryLimit = 100;
const isPilot = import.meta.env.DEV || import.meta.env.MODE === "dev";
type Stage =
  | "login-id" | "login-auth" | "login-account" | "login-staff-screen" | "login-first-list"
  | "review-to-submit" | "claim-submit" | "claim-resubmit"
  | "claim-prefill" | "claim-form-ready"
  | "camera-picker" | "photo-preview" | "photo-decode" | "photo-corners" | "photo-export"
  | "receipt-hash" | "upload-slot" | "receipt-transfer" | "receipt-ocr";

let loginStarted: number | null = null;
let loginScreenShown = false;

export function markLoginStart(started: number) {
  loginStarted = started;
  loginScreenShown = false;
}

export function markStaffScreen() {
  if (loginStarted === null || loginScreenShown) return;
  loginScreenShown = true;
  finishTiming("login-staff-screen", loginStarted);
}

export function markFirstStaffList() {
  if (loginStarted === null) return;
  finishTiming("login-first-list", loginStarted);
  loginStarted = null;
}

export function startTiming(): number {
  return performance.now();
}

export function finishTiming(stage: Stage, start: number) {
  if (!isPilot) return;
  const name = `epc:${stage}`;
  try {
    if (performance.getEntriesByName(name, "measure").length >= entryLimit) performance.clearMeasures(name);
    performance.measure(name, { start, end: performance.now() });
  } catch {
    // User Timing is optional on older in-app browsers.
  }
}
