// Warm-up of the auto-read functions (design 6.9.3 깨우기): a cheap ping when the draft is ready (email step) and
// when the user starts a scan or a pick, so the first read does not wait for a cold start. Throttled; never throws.
import { call } from "../../../lib/api";

const THROTTLE_MS = 4 * 60_000;
let last = Number.NEGATIVE_INFINITY;

export function warmOcr(draftId: string | null | undefined, available: boolean, nowMs = Date.now()): boolean {
  if (!available || !draftId || nowMs - last < THROTTLE_MS) return false;
  last = nowMs;
  try {
    void call("suggestReceiptFields", { mode: "warm", draftId }).catch(() => undefined);
  } catch {
    // best effort
  }
  return true;
}

/** Tests only. */
export function resetWarmThrottle() {
  last = Number.NEGATIVE_INFINITY;
}
