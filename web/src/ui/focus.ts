// Focus helpers for Sheet and Menu.

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Focusable, visible elements inside `root`, in tab order. */
export function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest("[hidden],[inert]") && el.getClientRects().length > 0,
  );
}

/** Keeps Tab / Shift+Tab inside `root`. Call from a keydown handler. */
export function trapTab(e: { key: string; shiftKey: boolean; preventDefault: () => void }, root: HTMLElement) {
  if (e.key !== "Tab") return;
  const list = focusables(root);
  if (list.length === 0) {
    e.preventDefault();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const active = document.activeElement;
  const activeIndex = list.findIndex((el) => el === active);
  if (e.shiftKey && (activeIndex <= 0)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (activeIndex === -1 || activeIndex === list.length - 1)) {
    e.preventDefault();
    first.focus();
  }
}

/** Whether `el` can still take focus (in the document, not disabled, not hidden). */
export function canFocus(el: Element | null): el is HTMLElement {
  return !!el && el instanceof HTMLElement && el.isConnected && !(el as HTMLButtonElement).disabled
    && !el.closest("[hidden],[inert]") && el.getClientRects().length > 0;
}
