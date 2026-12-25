// Pure unit & fuzz tests for whole-keyboard presets, key matching and EVD1 share-code codec (QOL-2 §5).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PHYSICAL_KEYS } from '../src/protocol';
import type { Performance, PhysicalKey } from '../src/protocol';
import {
  BOARD_PRESET_MAX,
  BOARD_PRESET_NAME_MAX,
  SHARE_CODE_MAX_CHARS,
  SHARE_CODE_PREFIX,
  boardLayoutOf,
  boardPresetsValid,
  buildBoardPreset,
  cleanBoardPresetName,
  crc32,
  decodeBoardPreset,
  encodeBoardPreset,
  isBoardLayer0Ready,
  isPlainHidCode,
  matchBoardPreset,
  needsLayer0ForMatch,
  parseBoardPresets,
  type BoardPreset,
  type BoardPresetData,
  type BoardPresetDraft,
  type BoardPresetSet,
} from '../src/lib/boardPreset';

function makePerf(over: Partial<Performance> = {}): Performance {
  return {
    mode: 1,
    normalPress: 2.0,
    normalRelease: 2.0,
    rtFirstTouch: 1.0,
    rtPress: 0.3,
    rtRelease: 0.3,
    pressDeadStroke: 0.1,
    releaseDeadStroke: 0.1,
    axis: 2,
    calibrate: 1,
    axisV2Id: 12432,
    axisRangeMax: 3310,
    axisCoefficient: 20500,
    ...over,
  };
}

function makeSet(over: Partial<BoardPresetSet> = {}): BoardPresetSet {
  return {
    mode: 1,
    continuous: true,
    actuation: 1.0,
    rtPress: 0.3,
    rtRelease: 0.3,
    deadTop: 0.1,
    deadBottom: 0.1,
    ...over,
  };
}

function makeDraft(over: Partial<BoardPresetDraft> = {}): BoardPresetDraft {
  return {
    name: 'FPS Pro',
    layout: 'ae64',
    sets: [makeSet()],
    keys: [
      { row: 1, col: 0, code: 0x29, set: 0 },
      { row: 2, col: 2, code: 0x1a, set: 0 },
    ],
    ...over,
  };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63] + B64[(n >>> 6) & 63] + B64[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) out += B64[bytes[i] >>> 2] + B64[(bytes[i] & 3) << 4];
  else if (rem === 2) out += B64[bytes[i] >>> 2] + B64[((bytes[i] & 3) << 4) | (bytes[i + 1] >>> 4)] + B64[(bytes[i + 1] & 15) << 2];
  return out;
}

/** Wraps raw body bytes (without CRC) with a valid IEEE CRC-32 LE and `EVD1-` prefix. */
function craftEvd1(body: number[]): string {
  const buf = new Uint8Array(body.length + 4);
  buf.set(body, 0);
  const c = crc32(buf, body.length);
  buf[body.length] = c & 0xff;
  buf[body.length + 1] = (c >>> 8) & 0xff;
  buf[body.length + 2] = (c >>> 16) & 0xff;
  buf[body.length + 3] = (c >>> 24) & 0xff;
  return SHARE_CODE_PREFIX + toBase64Url(buf);
}

const u16 = (v: number): [number, number] => [v & 0xff, (v >>> 8) & 0xff];

function validPayloadBytes(opts: {
  format?: number;
  layout?: number;
  nameBytes?: number[];
  nameLenOverride?: number;
  sets?: number[][];
  setCountOverride?: number;
  keys?: number[][];
  keyCountOverride?: number;
  trailing?: number[];
} = {}): number[] {
  const nameBytes = opts.nameBytes ?? Array.from(new TextEncoder().encode('Test'));
  const sets = opts.sets ?? [[0x11, ...u16(1000), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]];
  const keys = opts.keys ?? [[1, 0, ...u16(0x04), 0]];
  return [
    opts.format ?? 1,
    opts.layout ?? 1,
    opts.nameLenOverride ?? nameBytes.length,
    ...nameBytes,
    opts.setCountOverride ?? sets.length,
    ...sets.flat(),
    opts.keyCountOverride ?? keys.length,
    ...keys.flat(),
    ...(opts.trailing ?? []),
  ];
}

describe('module purity and CRC-32', () => {
  it('boardPreset.ts has no Vue, Pinia, store or i18n imports', () => {
    const src = readFileSync(resolve('src/lib/boardPreset.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]vue['"]/);
    expect(src).not.toMatch(/from\s+['"]pinia['"]/);
    expect(src).not.toMatch(/from\s+['"][^'"]*stores\//);
    expect(src).not.toMatch(/from\s+['"][^'"]*i18n\//);
  });

  it('crc32 matches the IEEE 802.3 test vector ("123456789" -> 0xCBF43926)', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
  });
});

describe('name cleaning and layout helpers', () => {
  it('removes control and bidi-override characters, trims, and caps to 24 without splitting surrogate pairs', () => {
    expect(cleanBoardPresetName('  \u202eFPS\x00\x07\x7f\u009f\u200e\u2066 Pro\u2069  ')).toBe('FPS Pro');
    expect(cleanBoardPresetName('\u202e\x00\x1f   ')).toBe('');
    expect(cleanBoardPresetName('A'.repeat(40))).toBe('A'.repeat(BOARD_PRESET_NAME_MAX));
    // 23 ASCII chars + 1 emoji (2 UTF-16 code units = 25 total) must drop the emoji rather than leave a lone high surrogate.
    const edge = `${'a'.repeat(23)}😀`;
    const cleaned = cleanBoardPresetName(edge);
    expect(cleaned).toBe('a'.repeat(23));
    expect(/[\uD800-\uDFFF]/.test(cleaned)).toBe(false);
  });

  it('boardLayoutOf and needsLayer0ForMatch follow the AE64-family rule', () => {
    expect(boardLayoutOf('ae64')).toBe('ae64');
    expect(boardLayoutOf('ae64-unlisted')).toBe('ae64');
    expect(boardLayoutOf('generic')).toBe('other');
    expect(boardLayoutOf(undefined, true)).toBe('ae64');
    expect(boardLayoutOf(undefined, false)).toBe('other');

    expect(needsLayer0ForMatch('ae64', 'ae64')).toBe(false);
    expect(needsLayer0ForMatch('ae64', 'other')).toBe(true);
    expect(needsLayer0ForMatch('other', 'ae64')).toBe(true);
    expect(needsLayer0ForMatch('other', 'other')).toBe(true);
  });

  it('isPlainHidCode matches 0x04..0xE7 only', () => {
    expect(isPlainHidCode(0x04)).toBe(true);
    expect(isPlainHidCode(0xe7)).toBe(true);
    expect(isPlainHidCode(0x1a)).toBe(true);
    expect(isPlainHidCode(0x00)).toBe(false);
    expect(isPlainHidCode(0x03)).toBe(false);
    expect(isPlainHidCode(0xe8)).toBe(false);
    expect(isPlainHidCode(0xf001)).toBe(false);
    expect(isPlainHidCode(0x0104)).toBe(false);
  });
});

describe('buildBoardPreset', () => {
  it('deduplicates identical sets, skips unknown-mode keys, zeroes unread codes, and never stores switch/calibration fields', () => {
    const keys = PHYSICAL_KEYS.slice(0, 6);
    const values: Record<number, Performance> = {
      0: makePerf({ mode: 1, rtFirstTouch: 0.4, rtPress: 0.15, rtRelease: 0.2, pressDeadStroke: 0.05, releaseDeadStroke: 0.05 }),
      1: makePerf({ mode: 1, rtFirstTouch: 0.4, rtPress: 0.15, rtRelease: 0.2, pressDeadStroke: 0.05, releaseDeadStroke: 0.05, axisV2Id: 99999, axisRangeMax: 4000, calibrate: 0 }),
      2: makePerf({ mode: 2, rtFirstTouch: 0.8, rtPress: 0.25, rtRelease: 0.25, pressDeadStroke: 0.1, releaseDeadStroke: 0.1 }),
      3: makePerf({ mode: 0, normalPress: 2.0, rtPress: 0.9, rtRelease: 0.8, pressDeadStroke: 0.2, releaseDeadStroke: 0.2 }),
      4: makePerf({ mode: 0, normalPress: 2.0, rtPress: 0.1, rtRelease: 0.1, pressDeadStroke: 0.2, releaseDeadStroke: 0.2 }),
      5: makePerf({ mode: 7 as Performance['mode'] }), // unknown firmware mode: must NOT be saved
    };
    const layer0 = [0x29, 0x1e, 0x1f, 0x20, 0x21, 0x22];
    const unread = new Set<number>([1]);

    const built = buildBoardPreset({ layout: 'ae64', keys, values, layer0, layer0Unread: unread });
    expect(built).not.toBeNull();
    expect(built!.keys).toHaveLength(5); // key 5 (mode 7) excluded
    expect(built!.sets).toHaveLength(3); // keys 0&1 share set 0; key 2 is set 1; keys 3&4 share Standard set 2 despite different hidden RT fields
    expect(built!.keys[0]).toEqual({ row: keys[0].row, col: keys[0].col, code: 0x29, set: 0 });
    expect(built!.keys[1]).toEqual({ row: keys[1].row, col: keys[1].col, code: 0, set: 0 }); // unread -> 0
    expect(built!.sets[0]).toEqual({ mode: 1, continuous: true, actuation: 0.4, rtPress: 0.15, rtRelease: 0.2, deadTop: 0.05, deadBottom: 0.05 });
    expect(built!.sets[1]).toEqual({ mode: 1, continuous: false, actuation: 0.8, rtPress: 0.25, rtRelease: 0.25, deadTop: 0.1, deadBottom: 0.1 });
    expect(built!.sets[2]).toEqual({ mode: 0, continuous: false, actuation: 2.0, rtPress: 0, rtRelease: 0, deadTop: 0.2, deadBottom: 0.2 });

    const json = JSON.stringify(built);
    for (const forbidden of ['axis', 'calibrate', 'axisV2Id', 'axisRangeMax', 'axisCoefficient']) {
      expect(json).not.toContain(forbidden);
    }
  });

  it('returns null when no key has a known mode', () => {
    const keys = PHYSICAL_KEYS.slice(0, 2);
    const values = { 0: makePerf({ mode: 3 as Performance['mode'] }), 1: makePerf({ mode: 255 as Performance['mode'] }) };
    expect(buildBoardPreset({ layout: 'ae64', keys, values, layer0: [0x04, 0x05] })).toBeNull();
  });
});

describe('matchBoardPreset', () => {
  const genericKeys: PhysicalKey[] = [
    { id: 0, uiRow: 0, row: 0, col: 0, x: 0, y: 0, w: 1, name: 'K0' },
    { id: 1, uiRow: 0, row: 0, col: 1, x: 1, y: 0, w: 1, name: 'K1' },
    { id: 2, uiRow: 0, row: 0, col: 2, x: 2, y: 0, w: 1, name: 'K2' },
    { id: 3, uiRow: 0, row: 0, col: 3, x: 3, y: 0, w: 1, name: 'K3' },
  ];

  it('AE64 preset on AE64 board matches by (row, col) even when layer 0 is empty or remapped', () => {
    const setA = makeSet({ actuation: 0.4 });
    const setB = makeSet({ actuation: 1.5 });
    const preset: BoardPresetData = {
      layout: 'ae64',
      sets: [setA, setB],
      keys: [
        { row: PHYSICAL_KEYS[0].row, col: PHYSICAL_KEYS[0].col, code: 0x04, set: 0 },
        { row: PHYSICAL_KEYS[15].row, col: PHYSICAL_KEYS[15].col, code: 0x05, set: 1 },
        { row: 5, col: 20, code: 0x06, set: 0 }, // not on AE64 -> unmatched
      ],
    };
    const res = matchBoardPreset(preset, { layout: 'ae64', keys: PHYSICAL_KEYS, layer0: [] });
    expect(res.ready).toBe(true);
    expect(res.by).toBe('pos');
    expect(res.matched).toEqual([
      { id: 0, set: setA },
      { id: 15, set: setB },
    ]);
    expect(res.unmatched).toBe(1);
  });

  it('cross-layout matches by plain HID code 0x04..0xE7, first match, each keyboard key at most once', () => {
    const s0 = makeSet({ actuation: 0.3 });
    const s1 = makeSet({ actuation: 0.8 });
    const s2 = makeSet({ actuation: 1.5 });
    const preset: BoardPresetData = {
      layout: 'ae64',
      sets: [s0, s1, s2],
      keys: [
        { row: 1, col: 0, code: 0x04, set: 0 }, // A -> matches id 1 (first A)
        { row: 1, col: 1, code: 0x04, set: 1 }, // second A -> matches id 3 (second A)
        { row: 1, col: 2, code: 0x04, set: 2 }, // third A -> no keyboard key left -> unmatched!
        { row: 1, col: 3, code: 0xe7, set: 0 }, // Right GUI (upper boundary 0xE7) -> matches id 2
        { row: 1, col: 4, code: 0x03, set: 0 }, // below 0x04 -> unmatched
        { row: 1, col: 5, code: 0xe8, set: 0 }, // above 0xE7 -> unmatched
        { row: 1, col: 6, code: 0xf001, set: 0 }, // Fn -> unmatched
        { row: 1, col: 7, code: 0x0104, set: 0 }, // combo -> unmatched
        { row: 1, col: 8, code: 0x00, set: 0 }, // empty -> unmatched
      ],
    };
    // Board has [0x03, 0x04, 0xE7, 0x04]
    const res = matchBoardPreset(preset, {
      layout: 'other',
      keys: genericKeys,
      layer0: [0x03, 0x04, 0xe7, 0x04],
      layer0Unread: new Set(),
    });
    expect(res.ready).toBe(true);
    expect(res.by).toBe('code');
    expect(res.matched).toEqual([
      { id: 1, set: s0 },
      { id: 3, set: s1 },
      { id: 2, set: s0 },
    ]);
    expect(res.unmatched).toBe(6);
  });

  it('refuses to guess when layer 0 is not ready or has unread keys on a by-code path', () => {
    const preset = makeDraft({ layout: 'other' });
    // Empty layer 0
    expect(isBoardLayer0Ready(genericKeys, [], new Set())).toBe(false);
    expect(matchBoardPreset(preset, { layout: 'ae64', keys: genericKeys, layer0: [] })).toEqual({
      ready: false,
      by: 'code',
      matched: [],
      unmatched: 2,
    });
    // Unread key present
    const unreadRes = matchBoardPreset(preset, {
      layout: 'other',
      keys: genericKeys,
      layer0: [0x29, 0x1a, 0x04, 0x00],
      layer0Unread: new Set([3]),
    });
    expect(unreadRes.ready).toBe(false);
    expect(unreadRes.matched).toEqual([]);
  });

  it('never matches non-plain codes (0, layer, macro, combo, out of 0x04..0xE7) even when board and preset share the same code', () => {
    const s0 = makeSet({ actuation: 0.4 });
    const sharedNonPlain = [0x00, 0x03, 0xe8, 0xf001, 0xf101, 0xf300, 0x0104];
    const boardKeys: PhysicalKey[] = [
      ...sharedNonPlain.map((_, idx) => ({ id: idx, uiRow: 0, row: 0, col: idx, x: idx, y: 0, w: 1, name: `K${idx}` })),
      { id: sharedNonPlain.length, uiRow: 0, row: 0, col: sharedNonPlain.length, x: sharedNonPlain.length, y: 0, w: 1, name: 'A' },
    ];
    const layer0 = [...sharedNonPlain, 0x04];
    const preset: BoardPresetData = {
      layout: 'other',
      sets: [s0],
      keys: sharedNonPlain.map((code, idx) => ({ row: 1, col: idx, code, set: 0 })),
    };

    const res = matchBoardPreset(preset, { layout: 'other', keys: boardKeys, layer0, layer0Unread: new Set() });
    expect(res.ready).toBe(true);
    expect(res.by).toBe('code');
    expect(res.matched).toEqual([]);
    expect(res.unmatched).toBe(sharedNonPlain.length);
  });

  it('uses each board key at most once: two preset keys with one code on a board with one such key -> 1 matched, 1 unmatched', () => {
    const s0 = makeSet({ actuation: 0.3 });
    const s1 = makeSet({ actuation: 0.9 });
    const preset: BoardPresetData = {
      layout: 'ae64',
      sets: [s0, s1],
      keys: [
        { row: 1, col: 0, code: 0x04, set: 0 },
        { row: 1, col: 1, code: 0x04, set: 1 },
      ],
    };
    const res = matchBoardPreset(preset, {
      layout: 'other',
      keys: genericKeys.slice(0, 2),
      layer0: [0x04, 0x05],
      layer0Unread: new Set(),
    });
    expect(res.ready).toBe(true);
    expect(res.matched).toEqual([{ id: 0, set: s0 }]);
    expect(res.unmatched).toBe(1);
  });
});

describe('EVD1 share-code encoder & decoder', () => {
  it('round-trips AE64 and other presets with all modes and Unicode names', () => {
    const draft: BoardPresetDraft = {
      name: 'Bắn CS2 极速 🎯',
      layout: 'ae64',
      sets: [
        makeSet({ mode: 0, continuous: false, actuation: 2.345, rtPress: 0, rtRelease: 0, deadTop: 0.123, deadBottom: 0.456 }),
        makeSet({ mode: 1, continuous: true, actuation: 0.001, rtPress: 0.001, rtRelease: 2.0, deadTop: 0, deadBottom: 1.0 }),
        makeSet({ mode: 1, continuous: false, actuation: 10.0, rtPress: 0.25, rtRelease: 0.35, deadTop: 0.05, deadBottom: 0.05 }),
      ],
      keys: [
        { row: 1, col: 0, code: 0x29, set: 0 },
        { row: 2, col: 2, code: 0x1a, set: 1 },
        { row: 5, col: 14, code: 0xf001, set: 2 },
      ],
    };
    const code = encodeBoardPreset(draft);
    expect(code).not.toBeNull();
    expect(code!.startsWith('EVD1-')).toBe(true);
    expect(code!).not.toMatch(/[+/=]/);

    const decoded = decodeBoardPreset(code!);
    expect(decoded).toEqual({ ok: true, preset: draft });

    const otherDraft: BoardPresetDraft = { ...draft, layout: 'other' };
    const otherCode = encodeBoardPreset(otherDraft)!;
    expect(decodeBoardPreset(otherCode)).toEqual({ ok: true, preset: otherDraft });
  });

  it('64 keys with 64 distinct sets and worst-case 24-char 3-byte UTF-8 name stay under 2,000 characters', () => {
    const name = 'ệ'.repeat(24); // 24 UTF-16 code units = 72 UTF-8 bytes (max possible)
    expect(new TextEncoder().encode(name).length).toBe(72);
    const sets: BoardPresetSet[] = PHYSICAL_KEYS.map((_, i) => makeSet({
      mode: i % 3 === 0 ? 0 : 1,
      continuous: i % 3 === 1,
      actuation: Number((0.1 + i * 0.05).toFixed(3)),
      rtPress: i % 3 === 0 ? 0 : Number((0.05 + i * 0.01).toFixed(3)),
      rtRelease: i % 3 === 0 ? 0 : Number((0.06 + i * 0.01).toFixed(3)),
      deadTop: Number(((i % 10) * 0.01).toFixed(3)),
      deadBottom: Number(((i % 7) * 0.01).toFixed(3)),
    }));
    const keys = PHYSICAL_KEYS.map((k, i) => ({ row: k.row, col: k.col, code: 0x04 + i, set: i }));
    const draft: BoardPresetDraft = { name, layout: 'ae64', sets, keys };

    const code = encodeBoardPreset(draft)!;
    expect(code.length).toBeLessThan(2000);
    expect(decodeBoardPreset(code)).toEqual({ ok: true, preset: draft });
  });

  it('trims surrounding spaces, line breaks, backticks and quotes, but refuses inner whitespace', () => {
    const draft = makeDraft();
    const code = encodeBoardPreset(draft)!;
    for (const wrapped of [
      `  ${code}  `,
      `\r\n\t\`${code}\`\n`,
      `\`\`\`\n"${code}"\n\`\`\``,
      `“${code}”`,
      `'${code}'`,
      `「${code}」`,
    ]) {
      expect(decodeBoardPreset(wrapped), wrapped).toEqual({ ok: true, preset: draft });
    }
    const mid = Math.floor(code.length / 2);
    expect(decodeBoardPreset(`${code.slice(0, mid)} ${code.slice(mid)}`)).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset(`${code.slice(0, mid)}\n${code.slice(mid)}`)).toEqual({ ok: false, error: 'bad' });
  });

  it('reports newer for higher EVD version numbers and bad for invalid prefixes', () => {
    const body = encodeBoardPreset(makeDraft())!.slice(SHARE_CODE_PREFIX.length);
    expect(decodeBoardPreset(`EVD2-${body}`)).toEqual({ ok: false, error: 'newer' });
    expect(decodeBoardPreset(`  \`EVD10-AAAA\`  `)).toEqual({ ok: false, error: 'newer' });
    expect(decodeBoardPreset('EVD0-AAAA')).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('EVD02-AAAA')).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('EVD2-')).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('EVD2-not base64!')).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('EVD-AAAA')).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('evd1-' + body)).toEqual({ ok: false, error: 'bad' });
  });

  it('rejects input over 6,000 chars before any work', () => {
    const code = encodeBoardPreset(makeDraft())!;
    const padded = ' '.repeat(SHARE_CODE_MAX_CHARS - code.length + 1) + code;
    expect(padded.length).toBe(SHARE_CODE_MAX_CHARS + 1);
    expect(decodeBoardPreset(padded)).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('EVD1-' + 'A'.repeat(100_000))).toEqual({ ok: false, error: 'bad' });
  });

  it('refuses strict base64url violations including padding, +/, len%4===1, and non-zero trailing bits', () => {
    // Construct valid codes with body length % 4 === 2 and % 4 === 3 so we can mutate trailing bits directly.
    const findCodeWithRem = (wantRem: 2 | 3): string => {
      for (let len = 1; len <= 10; len++) {
        const c = encodeBoardPreset(makeDraft({ name: 'A'.repeat(len) }))!;
        if ((c.length - SHARE_CODE_PREFIX.length) % 4 === wantRem) return c;
      }
      throw new Error(`Could not find code with rem ${wantRem}`);
    };

    for (const rem of [2, 3] as const) {
      const valid = findCodeWithRem(rem);
      expect(decodeBoardPreset(valid).ok).toBe(true);
      const lastIdx = B64.indexOf(valid[valid.length - 1]);
      // Flip lowest bit of final char -> non-zero trailing bit (still decodes to same byte count if non-strict!)
      const corrupted = valid.slice(0, -1) + B64[lastIdx ^ 1];
      expect(decodeBoardPreset(corrupted), `rem=${rem} trailing bit`).toEqual({ ok: false, error: 'bad' });
      // Adding '=' padding
      expect(decodeBoardPreset(`${valid}=`)).toEqual({ ok: false, error: 'bad' });
    }
    expect(decodeBoardPreset('EVD1-ABCDE')).toEqual({ ok: false, error: 'bad' }); // len % 4 === 1
    expect(decodeBoardPreset('EVD1-ABCD+EFG')).toEqual({ ok: false, error: 'bad' });
    expect(decodeBoardPreset('EVD1-ABCD/EFG')).toEqual({ ok: false, error: 'bad' });
  });

  it('rejects every single-character change and every truncation of a valid code', () => {
    const code = encodeBoardPreset(makeDraft())!;
    // Every truncation
    for (let i = 0; i < code.length; i++) {
      expect(decodeBoardPreset(code.slice(0, i)), `trunc ${i}`).toEqual({ ok: false, error: 'bad' });
    }
    // Every single-character mutation (for prefix '1' -> '2' gives 'newer'; every other change gives 'bad')
    for (let i = 0; i < code.length; i++) {
      const orig = code[i];
      const replacement = orig === 'A' ? 'B' : orig === '1' ? '0' : 'A';
      const mutated = code.slice(0, i) + replacement + code.slice(i + 1);
      const res = decodeBoardPreset(mutated);
      expect(res.ok, `pos ${i} (${orig} -> ${replacement})`).toBe(false);
    }
  });

  it('rejects crafted payloads with a valid CRC and bad content, and cleans hostile names', () => {
    // Baseline valid crafted payload succeeds
    expect(decodeBoardPreset(craftEvd1(validPayloadBytes())).ok).toBe(true);

    // Crafted payload with control + bidi chars in name -> cleaned, never raw
    const dirtyNameBytes = Array.from(new TextEncoder().encode('\u202eEvil\x07\x00Name\u2066'));
    const cleanedRes = decodeBoardPreset(craftEvd1(validPayloadBytes({ nameBytes: dirtyNameBytes })));
    expect(cleanedRes.ok).toBe(true);
    if (cleanedRes.ok) expect(cleanedRes.preset.name).toBe('EvilName');

    // Name that becomes empty after cleaning -> rejected
    const emptyCleanBytes = Array.from(new TextEncoder().encode('\u202e\x07\x00  '));
    expect(decodeBoardPreset(craftEvd1(validPayloadBytes({ nameBytes: emptyCleanBytes })))).toEqual({ ok: false, error: 'bad' });

    const badPayloads: [string, number[]][] = [
      ['format 0', validPayloadBytes({ format: 0 })],
      ['format 2 inside EVD1', validPayloadBytes({ format: 2 })],
      ['layout 2', validPayloadBytes({ layout: 2 })],
      ['nameLen 0', validPayloadBytes({ nameBytes: [], nameLenOverride: 0 })],
      ['nameLen 73', validPayloadBytes({ nameBytes: new Array(73).fill(0x41), nameLenOverride: 73 })],
      ['invalid UTF-8 (0xff)', validPayloadBytes({ nameBytes: [0x41, 0xff] })],
      ['overlong UTF-8 (0xc0 0xaf)', validPayloadBytes({ nameBytes: [0xc0, 0xaf] })],
      ['UTF-8 surrogate (0xed 0xa0 0x80)', validPayloadBytes({ nameBytes: [0xed, 0xa0, 0x80] })],
      ['setCount 0', validPayloadBytes({ sets: [], setCountOverride: 0 })],
      ['setCount 129', validPayloadBytes({
        sets: Array.from({ length: 129 }, () => [0x00, ...u16(1000), ...u16(0), ...u16(0), ...u16(0), ...u16(0)]),
        setCountOverride: 129,
      })],
      ['mode unused bit 1 (0x02)', validPayloadBytes({ sets: [[0x02, ...u16(1000), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['mode unused bit 2 (0x04)', validPayloadBytes({ sets: [[0x05, ...u16(1000), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['mode unused bit 7 (0x80)', validPayloadBytes({ sets: [[0x91, ...u16(1000), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['mode continuous without RT (0x10)', validPayloadBytes({ sets: [[0x10, ...u16(1000), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['actuation 0 µm', validPayloadBytes({ sets: [[0x11, ...u16(0), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['actuation 10001 µm', validPayloadBytes({ sets: [[0x11, ...u16(10001), ...u16(300), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['rtPress 0 µm in RT mode', validPayloadBytes({ sets: [[0x11, ...u16(1000), ...u16(0), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['rtPress 2001 µm in RT mode', validPayloadBytes({ sets: [[0x11, ...u16(1000), ...u16(2001), ...u16(300), ...u16(100), ...u16(100)]] })],
      ['rtRelease 0 µm in RT mode', validPayloadBytes({ sets: [[0x01, ...u16(1000), ...u16(300), ...u16(0), ...u16(100), ...u16(100)]] })],
      ['rtRelease 2001 µm in Standard mode', validPayloadBytes({ sets: [[0x00, ...u16(1000), ...u16(0), ...u16(2001), ...u16(100), ...u16(100)]] })],
      ['deadTop 1001 µm', validPayloadBytes({ sets: [[0x11, ...u16(1000), ...u16(300), ...u16(300), ...u16(1001), ...u16(100)]] })],
      ['deadBottom 1001 µm', validPayloadBytes({ sets: [[0x11, ...u16(1000), ...u16(300), ...u16(300), ...u16(100), ...u16(1001)]] })],
      ['keyCount 0', validPayloadBytes({ keys: [], keyCountOverride: 0 })],
      ['keyCount 129', validPayloadBytes({
        keys: Array.from({ length: 129 }, (_, i) => [Math.floor(i / 21), i % 21, ...u16(0x04), 0]),
        keyCountOverride: 129,
      })],
      ['extra trailing byte before CRC', validPayloadBytes({ trailing: [0x00] })],
      ['truncated key record', validPayloadBytes({ keys: [[1, 0, 0x04, 0x00]], keyCountOverride: 1 })],
      ['row 6 out of range', validPayloadBytes({ keys: [[6, 0, ...u16(0x04), 0]] })],
      ['col 21 out of range', validPayloadBytes({ keys: [[1, 21, ...u16(0x04), 0]] })],
      ['set index out of range', validPayloadBytes({ keys: [[1, 0, ...u16(0x04), 1]] })],
      ['duplicate (row, col) key', validPayloadBytes({
        keys: [
          [1, 0, ...u16(0x04), 0],
          [1, 0, ...u16(0x05), 0],
        ],
      })],
    ];

    for (const [label, payload] of badPayloads) {
      expect(decodeBoardPreset(craftEvd1(payload)), label).toEqual({ ok: false, error: 'bad' });
    }
  });

  it('fuzzes random strings, random EVD1 strings and random CRC-valid binary payloads without ever throwing', () => {
    // Deterministic xorshift32 PRNG for reproducible fuzzing
    let state = 0x12345678;
    const next = (): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    };

    // 1. Random arbitrary strings
    for (let i = 0; i < 400; i++) {
      const len = next() % 300;
      let s = '';
      for (let j = 0; j < len; j++) s += String.fromCharCode(next() % 256);
      const res = decodeBoardPreset(s);
      expect(res.ok).toBe(false);
    }

    // 2. Random EVD1-prefixed base64url strings
    for (let i = 0; i < 400; i++) {
      const len = next() % 200;
      let body = '';
      for (let j = 0; j < len; j++) body += B64[next() & 63];
      const res = decodeBoardPreset(SHARE_CODE_PREFIX + body);
      expect(res.ok).toBe(false);
    }

    // 3. Random raw payloads with a valid CRC-32
    for (let i = 0; i < 300; i++) {
      const len = next() % 120;
      const bytes: number[] = [];
      for (let j = 0; j < len; j++) bytes.push(next() & 0xff);
      const res = decodeBoardPreset(craftEvd1(bytes));
      // Random bytes virtually never form a valid preset, and must never throw
      expect(typeof res.ok).toBe('boolean');
    }

    // 4. Non-string runtime inputs (hostile caller) never throw
    for (const bad of [null, undefined, 123, {}, []]) {
      expect(decodeBoardPreset(bad as unknown as string)).toEqual({ ok: false, error: 'bad' });
    }
  });
});

describe('strict storage parser (parseBoardPresets / boardPresetsValid)', () => {
  const item = (id: string, name = 'FPS', over: Record<string, unknown> = {}): BoardPreset => ({
    id,
    name,
    layout: 'ae64',
    sets: [makeSet()],
    keys: [{ row: 1, col: 0, code: 0x29, set: 0 }],
    ...over,
  } as BoardPreset);

  const wrap = (items: unknown[]) => JSON.stringify({ v: 1, items });

  it('accepts empty storage and up to 12 valid items', () => {
    expect(parseBoardPresets(wrap([]))).toEqual({ ok: true, data: { v: 1, items: [] } });
    const twelve = Array.from({ length: BOARD_PRESET_MAX }, (_, i) => item(`id${i}`, `Preset ${i}`));
    expect(boardPresetsValid(wrap(twelve))).toBe(true);
    const res = parseBoardPresets(wrap(twelve));
    expect(res.ok && res.data.items).toHaveLength(BOARD_PRESET_MAX);
  });

  it('rejects damaged, oversized, duplicated, out-of-range, or extra-field payloads', () => {
    const cases: [string, string][] = [
      ['bad json', '{'],
      ['wrong version', JSON.stringify({ v: 2, items: [] })],
      ['extra root key', JSON.stringify({ v: 1, items: [], extra: 1 })],
      ['13 items (> 12)', wrap(Array.from({ length: BOARD_PRESET_MAX + 1 }, (_, i) => item(`id${i}`, `P${i}`)))],
      ['duplicate id', wrap([item('a', 'One'), item('a', 'Two')])],
      ['duplicate name (case-insensitive)', wrap([item('a', 'FPS'), item('b', 'fps')])],
      ['untrimmed name', wrap([item('a', ' FPS')])],
      ['bidi in name', wrap([item('a', 'FPS\u202e')])],
      ['empty id', wrap([item('', 'FPS')])],
      ['bad layout', wrap([item('a', 'FPS', { layout: 'iso' })])],
      ['extra item field (switch)', wrap([{ ...item('a'), axisV2Id: 123 }])],
      ['extra set field', wrap([item('a', 'FPS', { sets: [{ ...makeSet(), calibrate: 1 }] })])],
      ['non-µm decimal actuation', wrap([item('a', 'FPS', { sets: [makeSet({ actuation: 1.2345 })] })])],
      ['Standard with continuous true', wrap([item('a', 'FPS', { sets: [makeSet({ mode: 0, continuous: true, rtPress: 0, rtRelease: 0 })] })])],
      ['duplicate key position', wrap([item('a', 'FPS', { keys: [{ row: 1, col: 0, code: 4, set: 0 }, { row: 1, col: 0, code: 5, set: 0 }] })])],
      ['key set out of bounds', wrap([item('a', 'FPS', { keys: [{ row: 1, col: 0, code: 4, set: 1 }] })])],
      ['key row out of bounds', wrap([item('a', 'FPS', { keys: [{ row: 6, col: 0, code: 4, set: 0 }] })])],
      ['empty sets', wrap([item('a', 'FPS', { sets: [] })])],
      ['empty keys', wrap([item('a', 'FPS', { keys: [] })])],
    ];
    for (const [label, raw] of cases) {
      expect(boardPresetsValid(raw), label).toBe(false);
    }
  });
});
