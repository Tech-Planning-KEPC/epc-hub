// Design 8.3.6 rule ⑤: a fixed bar (BottomBar, phone tab bar) must never cover the field that has focus.
// On focus, if the field's bottom edge is under the bars, scroll it up just enough (plus a small margin).
const MARGIN = 16;

/** Height covered at the bottom of the viewport by fixed/sticky bars that are currently shown. */
export function coveredBottom(doc: Document = document): number {
  let covered = 0;
  for (const el of doc.querySelectorAll<HTMLElement>(".ui-bottombar, nav.tabbar")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || (cs.position !== "fixed" && cs.position !== "sticky")) continue;
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.bottom >= window.innerHeight - 1) covered = Math.max(covered, window.innerHeight - r.top);
  }
  return covered;
}

/** Pure part, unit-tested: how far to scroll so a box ending at `bottom` clears `covered` px of bars. */
export function revealDelta(bottom: number, viewportHeight: number, covered: number, margin = MARGIN): number {
  const limit = viewportHeight - covered - margin;
  return bottom > limit ? bottom - limit : 0;
}

export function installFocusReveal(doc: Document = document): () => void {
  const onFocus = (e: FocusEvent) => {
    const t = e.target as HTMLElement | null;
    if (!t || !t.matches?.("input, select, textarea")) return;
    if (t.closest(".ui-bottombar, nav.tabbar, [role=dialog]")) return;
    requestAnimationFrame(() => {
      const d = revealDelta(t.getBoundingClientRect().bottom, window.innerHeight, coveredBottom(doc));
      if (d > 0) window.scrollBy({ top: d, behavior: "instant" as ScrollBehavior });
    });
  };
  doc.addEventListener("focusin", onFocus);
  return () => doc.removeEventListener("focusin", onFocus);
}
