// Pure measurements for design 8.3.6 (unit-tested in ui.test.ts).

/** Scale for showing a fixed-width sheet (print preview, Letter 816px) inside a box: never above 1. */
export function fitScale(boxWidth: number, sheetWidth: number): number {
  if (!(boxWidth > 0) || !(sheetWidth > 0)) return 1;
  return Math.min(1, boxWidth / sheetWidth);
}

/**
 * Whether the staff top menu fits on one line (8.3.6 rule 5): the bar width minus the logo and the name menu
 * (and the gaps between them) must hold the menu's full scroll width. `slack` absorbs sub-pixel rounding.
 */
export function menuFits(m: { bar: number; logo: number; end: number; menu: number; gaps?: number; slack?: number }): boolean {
  if (!(m.bar > 0)) return true; // not measured yet (or hidden): keep the full menu
  const available = m.bar - m.logo - m.end - (m.gaps ?? 0);
  return m.menu <= available + (m.slack ?? 1);
}
