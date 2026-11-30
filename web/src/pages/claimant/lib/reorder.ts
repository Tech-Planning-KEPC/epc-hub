// Receipt card reordering (design.md 8.1: cards can be reordered; that order is the receipt order in the printout).
// Shared by the up/down buttons and drag-and-drop so both paths produce the same result.

/** MIME type set on a receipt-card drag so file drop zones and other drop targets can tell it apart from files. */
export const CARD_DRAG_TYPE = "application/x-epc-receipt-card";

/** Moves the element at `from` to final position `to` (both clamped); returns the same array when nothing moves. */
export function moveTo<T>(list: readonly T[], from: number, to: number): T[] {
  const n = list.length;
  if (from < 0 || from >= n) return list as T[];
  const target = Math.max(0, Math.min(n - 1, to));
  if (target === from) return list as T[];
  const next = [...list];
  const [x] = next.splice(from, 1);
  next.splice(target, 0, x);
  return next;
}

/**
 * Final index for a card dragged from `from` and dropped before (`after` false) or after (`after` true) the card at
 * `over`. Removing the dragged card first shifts later positions down by one.
 */
export function dropIndex(from: number, over: number, after: boolean): number {
  const insertAt = over + (after ? 1 : 0);
  return from < insertAt ? insertAt - 1 : insertAt;
}
