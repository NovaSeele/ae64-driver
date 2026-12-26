// Part labels for AE64 full-board progress lines (split out of boardSummary so App.vue stays off the board engine).
import type { MessageKey } from '../i18n/vi';
import type { Section } from './boardPlan';

export const PART_KEYS: Record<Section, MessageKey> = {
  keymap: 'bk.part.keymap',
  advanced: 'bk.part.advanced',
  lighting: 'bk.part.lighting',
  name: 'bk.part.name',
  macros: 'bk.part.macros',
  settings: 'bk.part.settings',
};

/** Capitalizes the first character of a lower-case `bk.part.*` label for progress lines ("Profile 2 / 4 · Keymap"). */
export function capitalizePart(part: string): string {
  if (!part) return part;
  const [first, ...rest] = [...part];
  return first.toLocaleUpperCase() + rest.join('');
}
