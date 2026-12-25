// Wallpaper guard: panel opacity floor (no veil counted) and the colour box scan at native resolution.
// Pure maths except the getPropertyValue case.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { contrast, hexToRgb, lum, MIN_CONTRAST, mix, type Rgb } from '../src/color';
import { ALL_TEXT, readGuardTokens, wallFloors, worstIn, type GuardTokens } from '../src/data/wallpaperGuard';
import { scanBox, TILE } from '../src/data/wallpaperScan';
import { accentFor, themeBase } from '../src/accent';
import { THEMES, type ThemeId } from '../src/theme';
import type { ColourBox } from '../src/data/wallpaperStore';

// ---- each theme's text tokens, from themes.css (all plain hex) ----
const CSS: Record<string, Record<string, string>> = {};
for (const m of readFileSync(resolve('src/styles/themes.css'), 'utf8').matchAll(/([^{}]+)\{([^}]*)\}/g)) {
  const id = /data-theme='([\w-]+)'/.exec(m[1])?.[1];
  if (!id) continue;
  CSS[id] = Object.fromEntries([...m[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((d) => [d[1], d[2].trim()]));
}
function tokens(id: ThemeId, acc?: string): GuardTokens {
  const v = (k: string): Rgb => hexToRgb(k === '--acc' && acc ? acc : CSS[id][k]);
  return { bg2: v('--bg-2'), all: ALL_TEXT.map(v) };
}

/** Colour boxes of sample images (dark, light, high-contrast, saturated accent). */
const IMG: Record<string, ColourBox> = {
  dusk: { lo: [4, 8, 23], hi: [89, 77, 129] },
  paper: { lo: [203, 214, 196], hi: [252, 242, 241] },
  bright: { lo: [6, 15, 28], hi: [255, 255, 255] },
  'paper+leaf': { lo: [0, 214, 1], hi: [252, 253, 241] },
};
const WORST: ColourBox = { lo: [0, 0, 0], hi: [255, 255, 255] };

/** Worst-case (black..white) panel floor (%) for all 11 themes with real themes.css tokens. */
const WORST_PANEL: Record<ThemeId, number> = {
  graphite: 94,
  light: 93,
  indigo: 92,
  'indigo-light': 94,
  gold: 94,
  ember: 94,
  aurora: 91,
  mint: 93,
  nord: 90,
  dracula: 91,
  rose: 93,
};
const pct = (x: number) => Math.round(x * 100);

const ratio = (y: number, z: number) => (Math.max(y, z) + 0.05) / (Math.min(y, z) + 0.05);
/** Same panel check with text luminances and targets computed once per token set. */
function checker(t: GuardTokens) {
  const panelT = t.all.map((c) => ({ y: lum(c), tgt: Math.min(MIN_CONTRAST, contrast(c, t.bg2)) - 1e-9 }));
  return (px: Rgb, a: number): boolean => {
    const ya = lum(mix(px, t.bg2, a));
    return panelT.every((c) => ratio(c.y, ya) >= c.tgt);
  };
}

describe('wallFloors: panel opacity floor', () => {
  it('returns the expected worst-case (black..white) panel floor for all 11 themes', () => {
    const got: Record<string, number> = {};
    for (const id of THEMES) {
      const f = wallFloors(WORST, tokens(id));
      expect(Object.keys(f)).toEqual(['panel']);
      got[id] = pct(f.panel);
    }
    expect(got).toEqual(WORST_PANEL);
  });

  it('a dark image keeps dark themes at 75 % and lifts light themes; a bright image keeps light themes low and lifts dark themes', () => {
    const darkOnGraphite = pct(wallFloors(IMG.dusk, tokens('graphite')).panel);
    const darkOnLight = pct(wallFloors(IMG.dusk, tokens('light')).panel);
    const brightOnGraphite = pct(wallFloors(IMG.paper, tokens('graphite')).panel);
    const brightOnLight = pct(wallFloors(IMG.paper, tokens('light')).panel);

    expect(darkOnGraphite).toBe(75);
    expect(darkOnLight).toBeGreaterThan(85);
    expect(darkOnLight).toBeLessThanOrEqual(WORST_PANEL.light);
    expect(brightOnLight).toBe(75);
    expect(brightOnGraphite).toBeGreaterThan(85);
    expect(brightOnGraphite).toBeLessThanOrEqual(WORST_PANEL.graphite);
  });

  it('a custom accent is included in ALL_TEXT and raises the panel floor when closer to 4.5:1', () => {
    const nAcc = accentFor('#3a2bd1', themeBase('nord')).vars['--acc'];
    const baseN = pct(wallFloors(WORST, tokens('nord')).panel);
    const customN = pct(wallFloors(WORST, tokens('nord', nAcc)).panel);
    const baseL = pct(wallFloors(WORST, tokens('light')).panel);
    const customL = pct(wallFloors(WORST, tokens('light', '#757575')).panel);
    expect(customN).toBeGreaterThan(baseN);
    expect(customL).toBeGreaterThan(baseL);
    expect(checker(tokens('nord', nAcc))([255, 255, 255], customN / 100)).toBe(true);
    expect(checker(tokens('light', '#757575'))([0, 0, 0], customL / 100)).toBe(true);
  });

  it('the mid-tone text case: the box gives 100 %; checking only black and white misses mid-grey (1.00:1)', () => {
    const mid: Rgb = [97, 97, 97];
    const t: GuardTokens = { bg2: [30, 32, 36], all: [mid] };
    expect(contrast(mid, t.bg2)).toBeLessThan(MIN_CONTRAST);
    expect(pct(wallFloors(WORST, t).panel)).toBe(100);
    let worst = 99;
    for (let g = 0; g <= 255; g++) worst = Math.min(worst, contrast(mid, mix([g, g, g], t.bg2, 0.75)));
    expect(worst).toBeLessThan(contrast(mid, t.bg2));
  });

  it('random colours in each box (3000 + 8 corners) on every theme: 0 fail at the panel floor and at every panel opacity above it', () => {
    let seed = 11;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    let tried = 0, failFloor = 0, failAbove = 0;
    for (const id of THEMES) {
      const t = tokens(id);
      const ok = checker(t);
      for (const box of Object.values(IMG)) {
        const f = wallFloors(box, t);
        const corners: Rgb[] = [];
        for (let i = 0; i < 8; i++) corners.push([0, 1, 2].map((k) => ((i >> k) & 1 ? box.hi[k] : box.lo[k])) as unknown as Rgb);
        const pts: Rgb[] = [...corners, ...Array.from({ length: 3000 }, () => [0, 1, 2].map((k) => box.lo[k] + rnd() * (box.hi[k] - box.lo[k])) as unknown as Rgb)];
        for (const p of pts) {
          tried++;
          if (!ok(p, f.panel)) failFloor++;
          for (let a = Math.round((f.panel + 0.05) * 100) / 100; a <= 1; a = Math.round((a + 0.05) * 100) / 100) if (!ok(p, a)) failAbove++;
        }
      }
    }
    expect(tried).toBe(11 * 4 * 3008);
    expect(failFloor).toBe(0);
    expect(failAbove).toBe(0);
  });

  it('the theme target: a colour below 4.5 on plain bg-2 keeps its own level; a = 1 always passes', () => {
    for (const id of THEMES) {
      const t = tokens(id);
      const ok = checker(t);
      for (const box of [WORST, ...Object.values(IMG)]) {
        for (const p of [box.lo, box.hi]) expect(ok(p, 1), id).toBe(true);
      }
    }
    // worstIn: inside the interval is 1, outside the contrast at the nearer end
    expect(worstIn([128, 128, 128], 0, 1)).toBe(1);
    expect(worstIn([0, 0, 0], 0.5, 1)).toBeCloseTo(0.55 / 0.05, 9);
  });

  it('reads the tokens with getPropertyValue (inline hex on the root, a custom accent included)', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const t = tokens('graphite', '#8394ff');
    const hex = (c: Rgb) => '#' + c.map((x) => x.toString(16).padStart(2, '0')).join('');
    el.style.setProperty('--bg-2', hex(t.bg2));
    ALL_TEXT.forEach((k, i) => el.style.setProperty(k, hex(t.all[i])));
    const got = readGuardTokens(el);
    expect(got).toEqual(t);
    expect(got.all[ALL_TEXT.indexOf('--acc')]).toEqual([0x83, 0x94, 0xff]);
    el.remove();
  });
});

describe('J test 7: the colour box at native resolution', () => {
  /** A black 4000 × 3000 image with a 3 × 3 white block at (bx, by), read like the Worker reads it. */
  function image(bx: number, by: number) {
    const W = 4000, H = 3000;
    let calls = 0;
    const read = (x: number, y: number, w: number, h: number) => {
      calls++;
      const d = new Uint8ClampedArray(w * h * 4);
      for (let yy = Math.max(by, y); yy < Math.min(by + 3, y + h); yy++) {
        for (let xx = Math.max(bx, x); xx < Math.min(bx + 3, x + w); xx++) d.fill(255, ((yy - y) * w + (xx - x)) * 4, ((yy - y) * w + (xx - x)) * 4 + 4);
      }
      return d;
    };
    return { W, H, read, calls: () => calls };
  }

  it('a 3 × 3 white block on a black 4000 × 3000 image: hi is white, lo is black; tiles of 1024', () => {
    const im = image(2001, 1503);
    expect(scanBox(im.W, im.H, im.read)).toEqual({ lo: [0, 0, 0], hi: [255, 255, 255] });
    expect(im.calls()).toBe(Math.ceil(4000 / TILE) * Math.ceil(3000 / TILE));
  });

  it('the block across the corner of four tiles (1023..1025) is still found', () => {
    const im = image(1023, 1023);
    expect(scanBox(im.W, im.H, im.read).hi).toEqual([255, 255, 255]);
  });

  it('mutant "average down to 256 px, then take the extremes" loses the block (10 here; [2, 2, 2] in Chromium, extremes.txt)', () => {
    // An area average to 256 px wide: the 3 × 3 block is diluted into a ~16 × 16 cell. Chromium's high-quality resampling
    // (extremes.txt) dilutes it further, to 2. Either way the box is not white, so the test above turns red under it.
    const im = image(2001, 1503);
    const sw = 256, sh = Math.round((256 * 3000) / 4000);
    const full = im.read(0, 0, im.W, im.H);
    let hi = 0;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const x0 = Math.floor((x * im.W) / sw), x1 = Math.floor(((x + 1) * im.W) / sw);
        const y0 = Math.floor((y * im.H) / sh), y1 = Math.floor(((y + 1) * im.H) / sh);
        let s = 0, n = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { s += full[(yy * im.W + xx) * 4]; n++; }
        hi = Math.max(hi, Math.round(s / n));
      }
    }
    expect(hi).toBe(10);
    expect(scanBox(im.W, im.H, im.read).hi[0]).toBe(255);
  });

  it('a strong pixel sets one corner only: a #00fd01 block on "paper"-like pixels gives lo [0, 214, 1]', () => {
    const px: Rgb[] = [[203, 230, 196], [252, 214, 241], [230, 242, 200], [0, 253, 1]];
    const read = (x: number, y: number, w: number, h: number) => {
      const d = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) { const p = px[(x + y + i) % px.length]; d.set([p[0], p[1], p[2], 255], i * 4); }
      return d;
    };
    expect(scanBox(2, 2, read)).toEqual({ lo: [0, 214, 1], hi: [252, 253, 241] });
  });
});

describe('review J-TEST-1: the target of a token the theme itself has below 4.5 (wallFloors itself)', () => {
  // No theme in themes.css has such a token today (every text token is >= 4.5 on --bg-2), so the set is
  // Graphite's / Light's with --fg-4 moved under 4.5. On an image darker (lighter) than --bg-2, that token keeps at least
  // its plain contrast at panel 75 %: its target is what it has on plain --bg-2, not 4.5.
  const withFg4 = (id: ThemeId, hex: string): GuardTokens => {
    const t = tokens(id);
    return { ...t, all: t.all.map((c, i) => (ALL_TEXT[i] === '--fg-4' ? hexToRgb(hex) : c)) };
  };
  const BLACK: ColourBox = { lo: [0, 0, 0], hi: [0, 0, 0] };
  const WHITE: ColourBox = { lo: [255, 255, 255], hi: [255, 255, 255] };

  it('Graphite, --fg-4 #5f6368 (below 4.5 on --bg-2), a black image: panel stays at 75 %', () => {
    const t = withFg4('graphite', '#5f6368');
    expect(contrast(hexToRgb('#5f6368'), t.bg2)).toBeLessThan(MIN_CONTRAST);
    expect(contrast(hexToRgb('#5f6368'), [0, 0, 0])).toBeLessThan(MIN_CONTRAST); // so a 4.5 target could never be met here
    expect(wallFloors(BLACK, t)).toEqual({ panel: 0.75 });
    expect(wallFloors(BLACK, t)).toEqual(wallFloors(BLACK, tokens('graphite')));
  });

  it('Light, --fg-4 #959ca5 (below 4.5 on --bg-2), a white image: panel stays at 75 %', () => {
    const t = withFg4('light', '#959ca5');
    expect(contrast(hexToRgb('#959ca5'), t.bg2)).toBeLessThan(MIN_CONTRAST);
    expect(contrast(hexToRgb('#959ca5'), [255, 255, 255])).toBeLessThan(MIN_CONTRAST);
    expect(wallFloors(WHITE, t)).toEqual({ panel: 0.75 });
  });

  it('the same token on an image brighter than Graphite --bg-2 cannot keep its plain contrast below 100 %: panel 100 %', () => {
    const f = wallFloors(IMG.dusk, withFg4('graphite', '#5f6368'));
    expect(f).toEqual({ panel: 1 });
  });
});

describe('review J-TEST-2: the tile edges of the scan', () => {
  /** A grey W × H image with one pixel of another colour at (px, py); records every rectangle read. */
  function image(_w: number, _h: number, px: number, py: number, rgb: Rgb) {
    const reads: [number, number, number, number][] = [];
    const read = (x: number, y: number, w: number, h: number) => {
      reads.push([x, y, w, h]);
      const d = new Uint8ClampedArray(w * h * 4).fill(128);
      if (px >= x && px < x + w && py >= y && py < y + h) d.set(rgb, ((py - y) * w + (px - x)) * 4);
      return d;
    };
    return { read, reads };
  }
  /** Every pixel is read exactly once: the areas add up to W × H and no two rectangles overlap. */
  function coverage(W: number, H: number, reads: [number, number, number, number][]) {
    const seen = new Uint8Array(W * H);
    let area = 0;
    for (const [x, y, w, h] of reads) {
      area += w * h;
      for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) seen[yy * W + xx]++;
    }
    return { area, once: seen.every((n) => n === 1) };
  }

  it('a pixel in column 1024 (the first of the second tile) of a 2500 × 1100 image is found', () => {
    const { read, reads } = image(2500, 1100, 1024, 5, [255, 0, 0]);
    expect(scanBox(2500, 1100, read)).toEqual({ lo: [128, 0, 0], hi: [255, 128, 128] });
    expect(coverage(2500, 1100, reads)).toEqual({ area: 2500 * 1100, once: true });
    expect(reads).toHaveLength(6);
  });

  it('a pixel in row 1024, and one in column 2048 (third tile) of a 3000 × 2100 image', () => {
    const a = image(3000, 2100, 7, 1024, [0, 255, 0]);
    expect(scanBox(3000, 2100, a.read)).toEqual({ lo: [0, 128, 0], hi: [128, 255, 128] });
    expect(coverage(3000, 2100, a.reads)).toEqual({ area: 3000 * 2100, once: true });
    const b = image(3000, 2100, 2048, 2048, [0, 0, 255]);
    expect(scanBox(3000, 2100, b.read)).toEqual({ lo: [0, 0, 128], hi: [128, 128, 255] });
  });

  it('the last column and row (2499, 1099) are read too', () => {
    const { read, reads } = image(2500, 1100, 2499, 1099, [9, 9, 9]);
    expect(scanBox(2500, 1100, read)).toEqual({ lo: [9, 9, 9], hi: [128, 128, 128] });
    expect(coverage(2500, 1100, reads).once).toBe(true);
  });
});
