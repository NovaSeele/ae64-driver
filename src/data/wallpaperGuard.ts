// The wallpaper guard: the smallest panel opacity (--bg-2) that keeps every text colour at its target on every colour the
// image layer can show, with no veil counted.
import { contrast, hexToRgb, lum, MIN_CONTRAST, mix, type Rgb } from '../color';
import type { ColourBox } from './wallpaperStore';

/** The theme's panel surface and every text colour drawn on panels. */
export interface GuardTokens { bg2: Rgb; all: Rgb[] }
export interface Floors { panel: number }

const HUES = ['yellow', 'orange', 'red', 'pink', 'purple', 'indigo', 'blue', 'cyan', 'green'].map((h) => `--hue-${h}`);
/** Every token that is ever a text colour on panels (cards, page panels, plates). */
export const ALL_TEXT = ['--fg-1', '--fg-2', '--fg-3', '--fg-4', '--acc', '--ok', '--warn', '--danger', '--info', '--m-press', '--m-release', ...HUES] as const;

/**
 * Contrast is V-shaped in background luminance: over the luminances y0..y1 the worst value is 1 when the text's own
 * luminance is inside, else the contrast at the nearer end.
 */
export function worstIn(c: Rgb, y0: number, y1: number): number {
  const y = lum(c);
  if (y >= y0 && y <= y1) return 1;
  const e = y < y0 ? y0 : y1;
  return (Math.max(y, e) + 0.05) / (Math.min(y, e) + 0.05);
}

/**
 * A panel surface is a per-channel gamma mix of the pixel with --bg-2 (a positive share of the pixel), and luminance rises
 * with each channel, so over the box it takes exactly the luminances between mix(lo, bg-2, a) and mix(hi, bg-2, a). Target
 * per colour: 4.5:1, or what it already has on plain --bg-2 when the theme itself is below that, so a = 1 always passes.
 * No veil is counted, so the floor does not move while dragging the veil and any veil only makes contrast safer.
 */
export function wallFloors(box: ColourBox, t: GuardTokens): Floors {
  const ok = (a: number): boolean => {
    const y0 = lum(mix(box.lo, t.bg2, a));
    const y1 = lum(mix(box.hi, t.bg2, a));
    return t.all.every((c) => worstIn(c, y0, y1) >= Math.min(MIN_CONTRAST, contrast(c, t.bg2)) - 1e-9);
  };
  let a = 0.75;
  while (a < 1 && !ok(a)) a = Math.round((a + 0.01) * 100) / 100;
  return { panel: a };
}

const HEX = /^#[0-9a-f]{6}$/i;

/**
 * Reads the text tokens with getPropertyValue (theme tokens and a custom accent are plain hex). A token that is not hex (a
 * future theme with color-mix) is resolved by a probe element with its transition off: under reduced motion base.css gives
 * every element a 0.01 ms transition, and a probe read right after a change would give the old colour (DESIGN J §3.6).
 */
export function readGuardTokens(el: Element = document.documentElement, overrides: Partial<Record<string, string>> = {}): GuardTokens {
  const cs = getComputedStyle(el);
  let probe: HTMLElement | null = null;
  const read = (k: string): Rgb => {
    const v = (overrides[k] ?? cs.getPropertyValue(k)).trim();
    if (HEX.test(v)) return hexToRgb(v);
    if (!probe) {
      probe = document.createElement('span');
      probe.style.setProperty('transition', 'none', 'important');
      probe.style.setProperty('position', 'absolute');
      probe.style.setProperty('visibility', 'hidden');
      el.appendChild(probe);
    }
    probe.style.color = '';
    probe.style.color = v || `var(${k})`;
    const m = getComputedStyle(probe).color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
    return [m[0], m[1], m[2]];
  };
  try {
    return { bg2: read('--bg-2'), all: ALL_TEXT.map(read) };
  } finally {
    (probe as HTMLElement | null)?.remove();
  }
}
