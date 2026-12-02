// Small layout hooks shared by the ui components (BottomBar, StaffLayout tab bar).
import { useEffect, useState, useSyncExternalStore } from "react";

/** Phone breakpoint (design 3.1): < 640px. */
export const PHONE_QUERY = "(max-width: 639px)";

/** True while the media query matches. SSR/tests without matchMedia: false. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window === "undefined" || !window.matchMedia) return () => {};
      const mq = window.matchMedia(query);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(query).matches : false),
    () => false,
  );
}

/** True on phones (< 640px). */
export const useIsPhone = () => useMediaQuery(PHONE_QUERY);

const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "range", "color", "image", "hidden"]);

/** Whether an element brings up the on-screen keyboard (text inputs, selects, textareas, contenteditable). */
export function isTypingTarget(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(el.type);
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  return el instanceof HTMLElement && el.isContentEditable;
}

/** Keyboard rule (design 8.3.3 BottomBar, 27th review F6): a typing field has focus AND the visual viewport
 *  is shorter than 75% of the window height. */
export function keyboardRule(typingFocused: boolean, visualHeight: number | null, innerHeight: number): boolean {
  if (!typingFocused || visualHeight == null || innerHeight <= 0) return false;
  return visualHeight < innerHeight * 0.75;
}

/** True while the on-screen keyboard is (very likely) open. Hide fixed bottom bars / tab bars while true and
 *  render the primary action in the content flow instead. If detection fails it stays false, and the bar
 *  still sits at the content end on larger screens / in-flow when the keyboard is open. */
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const vv = window.visualViewport;
    let raf = 0;
    const update = () => {
      cancelAnimationFrame(raf);
      // Focus moves between fields fire focusout then focusin; measure after both.
      raf = requestAnimationFrame(() =>
        setOpen(keyboardRule(isTypingTarget(document.activeElement), vv ? vv.height : null, window.innerHeight)),
      );
    };
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);
    vv?.addEventListener("resize", update);
    window.addEventListener("resize", update);
    update();
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
      vv?.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
    };
  }, []);
  return open;
}
