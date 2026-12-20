// One-use flag for the toast after the first-visit data move reloads the page.
// Kept apart from dataMove.ts so sessionStorage lives in a file with only session keys.

export const MOVE_DONE_KEY = 'ae64.move.done';
export type MoveDone = '1' | 'wall';

/** Reads and clears the flag. */
export function takeMoveDone(): MoveDone | null {
  try {
    const v = sessionStorage.getItem(MOVE_DONE_KEY);
    if (v === null) return null;
    sessionStorage.removeItem(MOVE_DONE_KEY);
    return v === '1' || v === 'wall' ? v : null;
  } catch {
    return null;
  }
}

export function setMoveDone(kind: MoveDone = '1'): void {
  try { sessionStorage.setItem(MOVE_DONE_KEY, kind); } catch { /* no toast after the reload, nothing else lost */ }
}
