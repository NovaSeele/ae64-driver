// SWL step 3: strict parseReturned, parsePasted (bookmark / getAxisListV3 / HAR), store limits, and row rules.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SWL_HAR_MAX_BYTES,
  SWL_PASTE_MAX_BYTES,
  SWL_RETURNED_MAX_BYTES,
  parsePasted,
  parseReturned,
  serializeForCopy,
} from '../src/swl/parse';
import {
  SWL_MAX_BOARDS,
  SWL_STORE_PREFIX,
  getSwitchList,
  listStoredBoards,
  removeSwitchList,
  saveSwitchList,
  subscribeSwitchLists,
  switchListKey,
} from '../src/swl/store';
import {
  SWL_BOUNDS,
  acceptsImport,
  differsFromShared,
  listResult,
  ownListTriples,
  rowState,
  usableRowCount,
} from '../src/swl/rows';
import { SWL_STORE_SCHEMA } from '../src/swl/types';
import type { SwlRow } from '../src/swl/types';

function makeRawListJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    s: 'everdriver.switch-list/1',
    t: '0123456789abcdef0123456789abcdef',
    board: '0030000B',
    from: 'hub.xsyd.top',
    kind: 'v2',
    rows: [[4112, 3430, 22800, '磁玉轴', 'GATERON', '#dbfdcd']],
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('parseReturned (parse.ts)', () => {
  it('parses valid list and shape payloads, normalises board/from, and allows missing token', () => {
    const list = parseReturned(makeRawListJson());
    expect(list).toEqual({
      kind: 'list',
      board: '0030000b',
      from: 'hub.xsyd.top',
      listKind: 'v2',
      token: '0123456789abcdef0123456789abcdef',
      rows: [{ id: 4112, rangeUm: 3430, coefficient: 22800, name: '磁玉轴', group: 'GATERON', color: '#dbfdcd' }],
    });

    // Missing token -> token: ''
    const noTok = parseReturned(JSON.stringify({
      s: 'everdriver.switch-list/1',
      board: '0030000b',
      from: 'V2-DEV.XSYD.TOP',
      kind: 'v2',
      rows: [[4112, 3430, 22800, 'A', 'G', '']],
    }));
    expect(noTok).toEqual({
      kind: 'list',
      board: '0030000b',
      from: 'v2-dev.xsyd.top',
      listKind: 'v2',
      token: '',
      rows: [{ id: 4112, rangeUm: 3430, coefficient: 22800, name: 'A', group: 'G', color: '' }],
    });
    expect(parseReturned(makeRawListJson({ rows: [] }))).toEqual({ kind: 'unreadable' });

    // Valid shape
    const shape = parseReturned(JSON.stringify({
      s: 'everdriver.switch-shape/1',
      board: '0030000c',
      from: 'hub.xsyd.top:8443',
      names: { performance: ['axisList', 'isAxisStatus'], device: ['info'] },
    }));
    expect(shape.kind).toBe('shape');
    if (shape.kind === 'shape') {
      expect(Object.getPrototypeOf(shape.names)).toBeNull();
      expect(shape.names.performance).toEqual(['axisList', 'isAxisStatus']);
      expect(shape.token).toBe('');
    }
  });

  it('enforces 64 KB limit, exact keys, 8-hex board, valid host, whole numbers, and 400 vs 401 rows', () => {
    expect(parseReturned('')).toEqual({ kind: 'unreadable' });
    expect(parseReturned('not json')).toEqual({ kind: 'unreadable' });
    expect(parseReturned('null')).toEqual({ kind: 'unreadable' });
    expect(parseReturned('[]')).toEqual({ kind: 'unreadable' });

    // Unknown key at root refused
    expect(parseReturned(makeRawListJson({ extra: 1 }))).toEqual({ kind: 'unreadable' });
    // Wrong schema
    expect(parseReturned(makeRawListJson({ s: 'everdriver.switch-list/2' }))).toEqual({ kind: 'unreadable' });
    // Bad board
    for (const badBoard of ['', '0030000', '003000000', '0030000g', 12345]) {
      expect(parseReturned(makeRawListJson({ board: badBoard })), String(badBoard)).toEqual({ kind: 'unreadable' });
    }
    // Bad host
    for (const badHost of ['', 'https://hub.xsyd.top', 'hub.xsyd.top/path', 'user@hub.xsyd.top', '<script>', 'a'.repeat(81)]) {
      expect(parseReturned(makeRawListJson({ from: badHost })), badHost).toEqual({ kind: 'unreadable' });
    }
    // An odd number becomes 0: the row stays in the list but can never be chosen, and the other rows are kept
    for (const oddRow of [
      [4112.5, 3430, 22800, 'A', 'G', ''],
      [4112, 3430.1, 22800, 'A', 'G', ''],
      [4112, 3430, -1, 'A', 'G', ''],
      ['4112', 3430, 22800, 'A', 'G', ''],
      [4112, null, 22800, 'A', 'G', ''],
      [4112, 3430, 65536, 'A', 'G', ''],
    ]) {
      const p = parseReturned(makeRawListJson({ rows: [oddRow, [4112, 3430, 22800, 'B', 'G', '']] }));
      if (p.kind !== 'list') throw new Error('expected a list');
      expect(p.rows.map((r) => rowState(r, 'v2')), JSON.stringify(oddRow)).toEqual(['outside', 'ok']);
    }
    expect(parseReturned(makeRawListJson({ rows: [[4112, 3430, 22800, 'A', 'G']] }))).toEqual({ kind: 'unreadable' }); // wrong length

    // 400 rows accepted; 401 rows refused
    const rows400 = Array.from({ length: 400 }, (_, i) => [0x1000 + i, 3400, 20000, `S${i}`, 'G', '']);
    const ok400 = parseReturned(makeRawListJson({ rows: rows400 }));
    expect(ok400.kind).toBe('list');
    if (ok400.kind === 'list') expect(ok400.rows).toHaveLength(400);

    const rows401 = [...rows400, [0x2000, 3400, 20000, 'Extra', 'G', '']];
    expect(parseReturned(makeRawListJson({ rows: rows401 }))).toEqual({ kind: 'unreadable' });

    // 64 KB + 1 byte refused
    const base = makeRawListJson({ rows: [] });
    const padded = base + ' '.repeat(SWL_RETURNED_MAX_BYTES - base.length + 1);
    expect(parseReturned(padded)).toEqual({ kind: 'unreadable' });
  });

  it('handles __proto__/constructor/prototype keys harmlessly and cleans hostile names (bidi, HTML, NUL, surrogates, CSS color)', () => {
    // Prototype keys at root -> refused as unknown key
    const rootProto = '{"s":"everdriver.switch-list/1","board":"0030000b","from":"hub.xsyd.top","kind":"v2","rows":[],"__proto__":{"polluted":true}}';
    expect(parseReturned(rootProto)).toEqual({ kind: 'unreadable' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const rootCtor = '{"s":"everdriver.switch-list/1","board":"0030000b","from":"hub.xsyd.top","kind":"v2","rows":[],"constructor":{"polluted":true}}';
    expect(parseReturned(rootCtor)).toEqual({ kind: 'unreadable' });

    // Prototype keys in shape.names -> Object.create(null), dangerous keys dropped, Object.prototype untouched
    const shapeProto = '{"s":"everdriver.switch-shape/1","board":"0030000b","from":"hub.xsyd.top","names":{"__proto__":["evil"],"constructor":["bad"],"prototype":["nope"],"performance":["axisList"]}}';
    const parsedShape = parseReturned(shapeProto);
    expect(parsedShape.kind).toBe('shape');
    if (parsedShape.kind === 'shape') {
      expect(Object.getPrototypeOf(parsedShape.names)).toBeNull();
      expect(Object.keys(parsedShape.names)).toEqual(['performance']);
    }
    expect(({} as Record<string, unknown>).evil).toBeUndefined();

    // Hostile names: bidi, NUL, controls, HTML, lone surrogates, >40 chars, hostile CSS color
    const hostileName = `\u202E\u0000<b>Jade\u0007</b>\u2066\uFEFF${'A'.repeat(45)}`;
    const parsed = parseReturned(makeRawListJson({
      rows: [
        [4112, 3430, 22800, hostileName, '\u202EGAT\x00ERON', 'red; background:url(https://evil.test)'],
        [4128, 3390, 20000, 'ab😀cd\uD800e', 'TTC', '#ABC'],
      ],
    }));
    expect(parsed.kind).toBe('list');
    if (parsed.kind === 'list') {
      expect(parsed.rows[0].name).toBe(`<b>Jade</b>${'A'.repeat(29)}`);
      expect(parsed.rows[0].name.length).toBe(40);
      expect(parsed.rows[0].name).not.toMatch(/[\u0000-\u001f\u202e\u2066\ufeff]/);
      expect(parsed.rows[0].group).toBe('GATERON');
      expect(parsed.rows[0].color).toBe(''); // hostile CSS rejected
      expect(parsed.rows[1].name).toBe('ab😀cde'); // lone surrogate stripped, valid emoji kept
      expect(parsed.rows[1].color).toBe('#abc');
    }
  });
});

describe('parsePasted (bookmark result, getAxisListV3 response, HAR)', () => {
  it('accepts bookmark JSON, serializeForCopy output, #swl= hash, and full URL', () => {
    const json = makeRawListJson();
    const r1 = parsePasted(json, null);
    expect(r1.kind).toBe('list');
    if (r1.kind === 'list') {
      expect(r1.needsBoard).toBeUndefined();
      expect(r1.board).toBe('0030000b');

      // serializeForCopy strips token and round-trips cleanly
      const copied = serializeForCopy(r1);
      expect(copied).not.toContain('0123456789abcdef');
      const rCopy = parsePasted(copied, null);
      expect(rCopy).toEqual({ ...r1, token: '' });
    }

    const r2 = parsePasted(`#swl=${encodeURIComponent(json)}`, null);
    expect(r2.kind).toBe('list');
    const r3 = parsePasted(`https://everdriver.novaseele.com/#swl=${encodeURIComponent(json)}`, null);
    expect(r3.kind).toBe('list');
  });

  it('accepts a copied getAxisListV3 response (flat or grouped), sets needsBoard: true and uses connectedBoard', () => {
    const flatResp = JSON.stringify({
      code: 0,
      data: [
        {
          axis_name: '磁玉轴',
          type_name_en: 'GATERON',
          axis_color: '#dbfdcd',
          aixsDetail: [{ axis_id: 4112, axis_range_max: 3430, axis_coefficient: 22800 }],
        },
        {
          axis_name: '万磁王',
          type_name: 'TTC',
          axis_color: '#fb4848',
          aixsDetail: [{ axis_id: 8208, axis_range_max: 3420, axis_coefficient: 20500 }],
        },
      ],
    });

    const withBoard = parsePasted(flatResp, '0030000C');
    expect(withBoard).toEqual({
      kind: 'list',
      board: '0030000c',
      from: '',
      listKind: '',
      token: '',
      needsBoard: true,
      rows: [
        { id: 4112, rangeUm: 3430, coefficient: 22800, name: '磁玉轴', group: 'GATERON', color: '#dbfdcd' },
        { id: 8208, rangeUm: 3420, coefficient: 20500, name: '万磁王', group: 'TTC', color: '#fb4848' },
      ],
    });

    // Without connected keyboard: needsBoard: true, board: ''
    const withoutBoard = parsePasted(flatResp, null);
    expect(withoutBoard.kind).toBe('list');
    if (withoutBoard.kind === 'list') {
      expect(withoutBoard.needsBoard).toBe(true);
      expect(withoutBoard.board).toBe('');
    }

    // Grouped response shape
    const groupedResp = JSON.stringify({
      code: 0,
      data: [
        {
          type_name_en: 'GATERON',
          list: [{ axis_name: 'Jade', axis_color: '#dbfdcd', aixsDetail: [{ axis_id: 4112, axis_range_max: 3430, axis_coefficient: 22800 }] }],
        },
        {
          type_name_en: 'TTC',
          list: [{ axis_name: 'KOM', axis_color: '#fb4848', aixsDetail: [{ axis_id: 8208, axis_range_max: 3420, axis_coefficient: 20500 }] }],
        },
      ],
    });
    const grouped = parsePasted(groupedResp, '0030000b');
    expect(grouped.kind).toBe('list');
    if (grouped.kind === 'list') {
      expect(grouped.rows.map((r) => [r.id, r.group])).toEqual([[4112, 'GATERON'], [8208, 'TTC']]);
      expect(grouped.needsBoard).toBe(true);
    }
  });

  it('extracts only the getAxisListV3 body and board_id from a HAR; marker secrets in headers/cookies/other entries never come out', () => {
    const SECRETS = [
      'HAR_SECRET_MAKER_KEY_1',
      'HAR_SECRET_AUTH_BEARER_2',
      'HAR_SECRET_COOKIE_SID_3',
      'HAR_SECRET_QUERY_TOKEN_4',
      'HAR_SECRET_OTHER_BODY_5',
    ];
    const axisBody = JSON.stringify({
      code: 0,
      data: [
        {
          axis_name: 'Apollo',
          type_name_en: 'GATERON',
          axis_color: '#ffe919',
          aixsDetail: [{ axis_id: 4208, axis_range_max: 3130, axis_coefficient: 24500 }],
        },
      ],
    });
    const har = JSON.stringify({
      log: {
        version: '1.2',
        entries: [
          {
            request: {
              url: `https://hub.xsyd.top/api/login?key=${SECRETS[0]}`,
              headers: [{ name: 'Authorization', value: SECRETS[1] }],
              cookies: [{ name: 'sid', value: SECRETS[2] }],
            },
            response: { status: 200, content: { text: JSON.stringify({ token: SECRETS[4] }) } },
          },
          {
            request: {
              url: `https://api.xsyd.top/v3/getAxisListV3?token=${SECRETS[3]}&board_id=0030000E`,
              headers: [
                { name: 'X-Api-Key', value: SECRETS[0] },
                { name: 'Cookie', value: `sid=${SECRETS[2]}` },
              ],
              cookies: [{ name: 'session', value: SECRETS[2] }],
            },
            response: {
              status: 200,
              headers: [{ name: 'Set-Cookie', value: SECRETS[2] }],
              content: {
                mimeType: 'application/json',
                encoding: 'base64',
                text: btoa(axisBody),
              },
            },
          },
        ],
      },
    });

    const parsed = parsePasted(har, null);
    expect(parsed).toEqual({
      kind: 'list',
      board: '0030000e',
      from: 'api.xsyd.top',
      listKind: '',
      token: '',
      rows: [{ id: 4208, rangeUm: 3130, coefficient: 24500, name: 'Apollo', group: 'GATERON', color: '#ffe919' }],
    });
    const dump = JSON.stringify(parsed);
    for (const secret of SECRETS) {
      expect(dump).not.toContain(secret);
    }

    // Non-HAR > 256 KB refused
    expect(parsePasted('[' + ' '.repeat(SWL_PASTE_MAX_BYTES) + ']', '0030000b')).toEqual({ kind: 'unreadable' });

    // HAR > 256 KB (e.g. ~300 KB of unrelated entries) still accepted
    const bigHar = JSON.stringify({
      log: {
        version: '1.2',
        entries: [
          { request: { url: 'https://hub.xsyd.top/assets/app.js' }, response: { status: 200, content: { text: 'x'.repeat(300_000) } } },
          {
            request: { url: 'https://hub.xsyd.top/api/getAxisListV3?board_id=0030000f' },
            response: { status: 200, content: { text: axisBody } },
          },
        ],
      },
    });
    expect(bigHar.length).toBeGreaterThan(SWL_PASTE_MAX_BYTES);
    expect(bigHar.length).toBeLessThan(SWL_HAR_MAX_BYTES);
    const bigParsed = parsePasted(bigHar, null);
    expect(bigParsed.kind).toBe('list');
    if (bigParsed.kind === 'list') expect(bigParsed.board).toBe('0030000f');
  });
});

describe('store.ts (per-board storage, strict parser, 20-board eviction, subscribe)', () => {
  const sampleRow: SwlRow = { id: 4112, rangeUm: 3430, coefficient: 22800, name: 'Jade', group: 'GATERON', color: '#dbfdcd' };

  it('saves, reads, removes, and notifies subscribers under ae64:switch-list:<boardIdHex>', () => {
    const events: string[] = [];
    const unsub = subscribeSwitchLists((b) => events.push(b));

    expect(saveSwitchList('0030000B', { from: 'hub.xsyd.top', kind: 'v2', rows: [sampleRow], at: 1000 })).toBe(true);
    expect(localStorage.getItem(`${SWL_STORE_PREFIX}0030000b`)).not.toBeNull();
    expect(events).toEqual(['0030000b']);

    expect(getSwitchList('0030000b')).toEqual({
      schema: SWL_STORE_SCHEMA,
      at: 1000,
      from: 'hub.xsyd.top',
      kind: 'v2',
      rows: [sampleRow],
    });

    expect(removeSwitchList('0030000b')).toBe(true);
    expect(getSwitchList('0030000b')).toBeNull();
    expect(events).toEqual(['0030000b', '0030000b']);

    unsub();
    saveSwitchList('0030000b', { from: 'hub.xsyd.top', kind: 'v2', rows: [sampleRow], at: 2000 });
    expect(events).toHaveLength(2);
  });

  it('strictly rejects corrupt or tampered stored records', () => {
    const key = switchListKey('0030000b');
    const badRecords = [
      'not json',
      JSON.stringify({ schema: 'wrong/1', at: 1, from: 'hub.xsyd.top', kind: 'v2', rows: [] }),
      JSON.stringify({ schema: SWL_STORE_SCHEMA, at: 1, from: 'hub.xsyd.top', kind: 'v2', rows: [], extra: 1 }),
      JSON.stringify({ schema: SWL_STORE_SCHEMA, at: -5, from: 'hub.xsyd.top', kind: 'v2', rows: [] }),
      JSON.stringify({ schema: SWL_STORE_SCHEMA, at: 1, from: 'hub.xsyd.top/bad', kind: 'v2', rows: [] }),
      JSON.stringify({ schema: SWL_STORE_SCHEMA, at: 1, from: 'hub.xsyd.top', kind: 'v2', rows: [[4112, 3430, 22800, 'bad\u202ename', 'G', '']] }),
    ];
    for (const raw of badRecords) {
      localStorage.setItem(key, raw);
      expect(getSwitchList('0030000b'), raw).toBeNull();
    }
  });

  it('keeps at most 20 boards and evicts the oldest `at` on the 21st; returns false on storage failure without evicting', () => {
    for (let i = 1; i <= SWL_MAX_BOARDS; i++) {
      const board = i.toString(16).padStart(8, '0');
      expect(saveSwitchList(board, { from: 'hub.xsyd.top', kind: 'v2', rows: [sampleRow], at: i * 1000 })).toBe(true);
    }
    expect(listStoredBoards()).toHaveLength(20);

    // Updating an existing board keeps all 20 (no eviction)
    expect(saveSwitchList('00000005', { from: 'hub.xsyd.top', kind: 'v2', rows: [sampleRow], at: 99_000 })).toBe(true);
    expect(listStoredBoards()).toHaveLength(20);
    expect(getSwitchList('00000001')).not.toBeNull();

    // Adding a 21st board evicts the oldest `at` (00000001, at=1000)
    expect(saveSwitchList('00000015', { from: 'hub.xsyd.top', kind: 'v2', rows: [sampleRow], at: 21_000 })).toBe(true);
    expect(listStoredBoards()).toHaveLength(20);
    expect(getSwitchList('00000001')).toBeNull();
    expect(getSwitchList('00000002')).not.toBeNull();
    expect(getSwitchList('00000015')).not.toBeNull();

    // Storage failure on 22nd board returns false and rolls back the eviction of 00000002
    const origSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === switchListKey('00000016')) throw new DOMException('quota', 'QuotaExceededError');
      return origSet.call(this, k, v);
    });
    const events: string[] = [];
    const unsub = subscribeSwitchLists((b) => events.push(b));
    expect(saveSwitchList('00000016', { from: 'hub.xsyd.top', kind: 'v2', rows: [sampleRow], at: 22_000 })).toBe(false);
    expect(getSwitchList('00000002')).not.toBeNull();
    expect(getSwitchList('00000016')).toBeNull();
    expect(events).toEqual([]);
    unsub();
  });
});

describe('rows.ts (bounds, rowState, differsFromShared, listResult, acceptsImport, ownListTriples)', () => {
  it('computes SWL_BOUNDS from SHARED_SWITCHES (3130–4015, 13300–26800)', () => {
    expect(SWL_BOUNDS).toEqual({ rMin: 3130, rMax: 4015, cMin: 13300, cMax: 26800 });
  });

  it('classifies ok, outside, and fixedList rows accurately', () => {
    expect(rowState({ id: 0x1000, rangeUm: 3130, coefficient: 26800 }, 'v2')).toBe('ok');
    expect(rowState({ id: 0xffff, rangeUm: 4015, coefficient: 13300 }, '')).toBe('ok');
    expect(rowState({ id: 0x0fff, rangeUm: 3400, coefficient: 20000 }, 'v2')).toBe('outside');
    expect(rowState({ id: 0x10000, rangeUm: 3400, coefficient: 20000 }, 'v2')).toBe('outside');
    expect(rowState({ id: 4112, rangeUm: 3129, coefficient: 20000 }, 'v2')).toBe('outside');
    expect(rowState({ id: 4112, rangeUm: 4016, coefficient: 20000 }, 'v2')).toBe('outside');
    expect(rowState({ id: 4112, rangeUm: 3400, coefficient: 13299 }, 'v2')).toBe('outside');
    expect(rowState({ id: 4112, rangeUm: 3400, coefficient: 26801 }, 'v2')).toBe('outside');
    expect(rowState({ id: 4112, rangeUm: 3400.5, coefficient: 20000 }, 'v2')).toBe('outside');
    expect(rowState({ id: 4112, rangeUm: 3430, coefficient: 22800 }, 'v1')).toBe('fixedList');
    expect(rowState({ id: 1, rangeUm: 3430, coefficient: 22800 }, 'V1')).toBe('fixedList');
  });

  it('detects differsFromShared for known ids with different R or c', () => {
    // 4112 is Magnetic Jade: R=3430, c=22800 in SHARED_SWITCHES
    expect(differsFromShared({ id: 4112, rangeUm: 3430, coefficient: 22800 })).toBe(false);
    expect(differsFromShared({ id: 4112, rangeUm: 3500, coefficient: 22800 })).toBe(true);
    expect(differsFromShared({ id: 4112, rangeUm: 3430, coefficient: 22000 })).toBe(true);
    // Unknown id never differs from shared
    expect(differsFromShared({ id: 0x9999, rangeUm: 3400, coefficient: 20000 })).toBe(false);
  });

  it('computes listResult and usableRowCount', () => {
    const okRow: SwlRow = { id: 4112, rangeUm: 3430, coefficient: 22800, name: 'Jade', group: 'GATERON', color: '' };
    const outRow: SwlRow = { id: 100, rangeUm: 3430, coefficient: 22800, name: 'Low', group: '', color: '' };

    expect(usableRowCount([okRow, outRow], 'v2')).toBe(1);
    expect(listResult({ kind: 'list', board: '0030000b', from: 'hub.xsyd.top', listKind: 'v2', rows: [okRow, outRow], token: '' })).toBe('used');
    expect(listResult({ kind: 'list', board: '0030000b', from: 'hub.xsyd.top', listKind: 'v2', rows: [outRow], token: '' })).toBe('notUsable');
    expect(listResult({ kind: 'list', board: '0030000b', from: 'hub.xsyd.top', listKind: 'v1', rows: [okRow], token: '' })).toBe('notUsable');
    expect(listResult({ kind: 'shape', board: '0030000b', from: 'hub.xsyd.top', names: {}, token: '' })).toBe('notUsable');
    expect(listResult({ kind: 'unreadable' })).toBe('notUsable');
  });

  it('blocks AE64 Max (0030000d) and Pro (0030000a) in acceptsImport and ownListTriples', () => {
    expect(acceptsImport('0030000d')).toBe(false);
    expect(acceptsImport('0030000D')).toBe(false);
    expect(acceptsImport('0030000a')).toBe(false);
    expect(acceptsImport('0030000A')).toBe(false);
    expect(acceptsImport(null)).toBe(false);
    expect(acceptsImport('bad')).toBe(false);
    expect(acceptsImport('0030000b')).toBe(true);

    const okRow: SwlRow = { id: 4112, rangeUm: 3430, coefficient: 22800, name: 'Jade', group: 'GATERON', color: '' };
    const outRow: SwlRow = { id: 500, rangeUm: 3430, coefficient: 22800, name: 'Low', group: '', color: '' };
    saveSwitchList('0030000d', { from: 'hub.xsyd.top', kind: 'v2', rows: [okRow] });
    saveSwitchList('0030000b', { from: 'hub.xsyd.top', kind: 'v2', rows: [okRow, outRow] });
    saveSwitchList('0030000c', { from: 'hub.xsyd.top', kind: 'v1', rows: [okRow] });

    expect(ownListTriples('0030000d')).toEqual([]); // Max never uses imported list
    expect(ownListTriples('0030000b')).toEqual([{ axisV2Id: 4112, axisRangeMax: 3430, axisCoefficient: 22800 }]);
    expect(ownListTriples('0030000c')).toEqual([]); // v1 fixed list has no usable triples
  });
});
