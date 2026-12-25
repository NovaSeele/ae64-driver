// Pure search filtering and ranking for keycode pickers (KeyPicker, OutputPicker).

export interface SearchableKey {
  code: number;
  label: string;
  long?: string;
  /** Extra searchable text (e.g. a user-assigned macro name). */
  extra?: string;
}

/**
 * Filter and order keycode entries for `rawQuery` (case-insensitive).
 * Matches label, long name, extra text, or hex code (with or without `0x`).
 * Order: exact label match, label starts with query, then all remaining matches in their original order.
 */
export function searchKeyEntries<T extends SearchableKey>(items: readonly T[], rawQuery: string): T[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return items.slice();
  const hexQ = q.replace(/^0x/, '');
  const exact: T[] = [];
  const prefix: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    const lbl = item.label.toLowerCase();
    const long = (item.long ?? '').toLowerCase();
    const extra = (item.extra ?? '').toLowerCase();
    const matches = lbl.includes(q)
      || long.includes(q)
      || (extra !== '' && extra.includes(q))
      || item.code.toString(16) === hexQ;
    if (!matches) continue;
    if (lbl === q) exact.push(item);
    else if (lbl.startsWith(q)) prefix.push(item);
    else rest.push(item);
  }
  return [...exact, ...prefix, ...rest];
}

/** True when a keydown event is a plain, non-repeating Enter press and not an IME composition commit. */
export function isSearchEnter(ev: KeyboardEvent): boolean {
  return ev.key === 'Enter' && !ev.repeat && !ev.isComposing && ev.keyCode !== 229;
}
