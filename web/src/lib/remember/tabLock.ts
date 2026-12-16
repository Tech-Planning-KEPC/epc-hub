// 9.10.2 E: the per-tab id and the page-lifetime Web Lock `epc-tab-<tabId>` (no Firebase imports: main.tsx takes
// the lock before anything else on every page).
const TAB_KEY = "epcTabId";

export const hasLocks = () => typeof navigator !== "undefined" && !!navigator.locks?.request;

export function randomB64(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function tabId(): string {
  let id = sessionStorage.getItem(TAB_KEY);
  if (!id) {
    id = randomB64(12);
    sessionStorage.setItem(TAB_KEY, id);
  }
  return id;
}

let tabLockHeld = false;
/** E: every page takes `epc-tab-<tabId>` first and holds it while alive (session-only pending uses it). */
export function holdTabLock() {
  if (tabLockHeld || !hasLocks()) return;
  tabLockHeld = true;
  void navigator.locks.request(`epc-tab-${tabId()}`, () => new Promise<void>(() => undefined)).catch(() => undefined);
}

/** Is the pressing tab still alive (its epc-tab lock held)? */
export async function tabAlive(id: string): Promise<boolean> {
  if (!hasLocks() || !navigator.locks.query) return false;
  const s = await navigator.locks.query();
  return (s.held ?? []).some((l) => l.name === `epc-tab-${id}`);
}

