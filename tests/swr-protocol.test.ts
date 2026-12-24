// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  cleanProgress,
  cleanResult,
  formatProgress,
  MAX_PROGRESS_CLICKS,
  MAX_PROGRESS_MS,
  MAX_REQUEST_BYTES,
  MAX_RESULT_BYTES,
  parseRequest,
  PROGRESS_PAGES,
  REFUSED_BOARDS,
} from '../server/switch-runner/lib/protocol.mjs';

describe('switch-runner protocol: parseRequest', () => {
  it('accepts valid requests with exact keys board and vidPid', () => {
    expect(parseRequest('{"board":"00300009","vidPid":"1ca63009"}\n')).toEqual({
      ok: true,
      request: { board: '00300009', vidPid: '1ca63009' },
    });

    expect(parseRequest(JSON.stringify({ board: '0030000b', vidPid: '1ca6300b' }) + '\r\n')).toEqual({
      ok: true,
      request: { board: '0030000b', vidPid: '1ca6300b' },
    });

    expect(parseRequest(JSON.stringify({ board: 'deadbeef', vidPid: '00000000' }))).toEqual({
      ok: true,
      request: { board: 'deadbeef', vidPid: '00000000' },
    });
  });

  it('refuses shipped boards 0030000d and 0030000a with any vidPid via frozen REFUSED_BOARDS', () => {
    expect(Object.isFrozen(REFUSED_BOARDS)).toBe(true);
    expect(REFUSED_BOARDS).toEqual(['0030000d', '0030000a']);
    const vidPids = ['1ca6300d', '1ca6300a', '1ca63009', '00000000', 'deadbeef'];
    for (const board of REFUSED_BOARDS) {
      for (const vidPid of vidPids) {
        expect(parseRequest(JSON.stringify({ board, vidPid }) + '\n'), `${board}-${vidPid}`).toEqual({
          ok: false,
          reason: 'bad_request',
        });
      }
    }
  });

  it('rejects requests containing the removed axisList key', () => {
    const withAxis = [
      '{"board":"00300009","vidPid":"1ca63009","axisList":null}',
      '{"board":"00300009","vidPid":"1ca63009","axisList":[]}',
      '{"board":"00300009","vidPid":"1ca63009","axisList":[1,2,3]}',
    ];
    for (const input of withAxis) {
      expect(parseRequest(input), input).toEqual({ ok: false, reason: 'bad_request' });
    }
  });

  it('rejects hostile inputs: extra keys, __proto__, missing keys, wrong types, bad hex, all-zero board', () => {
    const cases: unknown[] = [
      null,
      123,
      '',
      '\n',
      'not-json',
      '[]',
      'null',
      '{}',
      '{"board":"00300009"}',
      '{"vidPid":"1ca63009"}',
      '{"board":"00300009","vidPid":"1ca63009","extra":1}',
      '{"board":"00300009","vidPid":"1ca63009","__proto__":{"polluted":true}}',
      '{"board":"00000000","vidPid":"1ca63009"}',
      '{"board":"0030000A","vidPid":"1ca63009"}',
      '{"board":"00300009","vidPid":"1CA63009"}',
      '{"board":"0030009","vidPid":"1ca63009"}',
      '{"board":12345678,"vidPid":"1ca63009"}',
      '{"board":"00300009","vidPid":123}',
    ];
    for (const input of cases) {
      expect(parseRequest(input), String(input)).toEqual({ ok: false, reason: 'bad_request' });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects requests over 4 KB and multi-line inputs', () => {
    const utf8Bytes = (s: string) => Buffer.from(s, 'utf8').length;
    const valid = '{"board":"00300009","vidPid":"1ca63009"}';
    const exact4k = ' '.repeat(MAX_REQUEST_BYTES - valid.length - 1) + valid + '\n';
    expect(utf8Bytes(exact4k)).toBe(MAX_REQUEST_BYTES);
    expect(parseRequest(exact4k).ok).toBe(true);

    const over4k = ' '.repeat(MAX_REQUEST_BYTES - valid.length) + valid + '\n';
    expect(utf8Bytes(over4k)).toBe(MAX_REQUEST_BYTES + 1);
    expect(parseRequest(over4k)).toEqual({ ok: false, reason: 'bad_request' });

    expect(parseRequest(`${valid}\n${valid}\n`)).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(`${valid}\n\n`)).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(`${valid}\r\n `)).toEqual({ ok: false, reason: 'bad_request' });
  });
});

describe('switch-runner protocol: cleanResult', () => {
  it('accepts valid success and failure results and rebuilds clean copies', () => {
    const okIn = {
      ok: true,
      kind: 'v2',
      from: 'hub.xsyd.top',
      rows: [[-0, 3400, 17664, 'White Wukong', 'Linear', '#ffffff']],
    };
    const okOut = cleanResult(okIn);
    expect(okOut).toEqual({
      ok: true,
      kind: 'v2',
      from: 'hub.xsyd.top',
      rows: [[0, 3400, 17664, 'White Wukong', 'Linear', '#ffffff']],
    });
    expect(okOut).not.toBe(okIn);

    for (const reason of ['maker_refused', 'maker_has_none', 'wrong_board', 'timeout', 'failed']) {
      expect(cleanResult({ ok: false, reason })).toEqual({ ok: false, reason });
    }
  });

  it('rejects hostile results to failed: 0/401 rows, missing fields, Infinity/NaN, long strings, extra keys, >256 KB', () => {
    const goodRow = [14544, 3400, 17664, 'Switch', 'Group', '#000'];
    const good = { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: [goodRow] };

    const hostile: unknown[] = [
      null,
      undefined,
      'ok',
      [],
      Object.create(null),
      { ok: false, reason: 'busy' },
      { ok: false, reason: 'bad_request' },
      { ok: false, reason: 'unknown' },
      { ok: false, reason: 'timeout', extra: 1 },
      { ok: false, reason: 'failed', at: 'launch' },
      { ok: false, reason: 'failed', stage: 'launch' },
      { ...good, rows: [] },
      { ...good, rows: Array.from({ length: 401 }, () => [...goodRow]) },
      { ok: true, kind: 'v2', from: 'hub.xsyd.top' },
      { ok: true, kind: 'v2', rows: [goodRow] },
      { ...good, extra: 'leak' },
      JSON.parse('{"ok":true,"kind":"v2","from":"hub.xsyd.top","rows":[[1,2,3,"a","b","c"]],"__proto__":{"x":1}}'),
      { ...good, kind: 'k'.repeat(21) },
      { ...good, from: 'f'.repeat(61) },
      { ...good, rows: [[Infinity, 3400, 17664, 'a', 'b', 'c']] },
      { ...good, rows: [[1, -Infinity, 17664, 'a', 'b', 'c']] },
      { ...good, rows: [[1, 2, Number.NaN, 'a', 'b', 'c']] },
      { ...good, rows: [[1, 2, 3, 'a', 'b']] },
      { ...good, rows: [[1, 2, 3, 'a', 'b', 'c', 'extra']] },
      { ...good, rows: [[1, 2, 3, 'n'.repeat(41), 'b', 'c']] },
      { ...good, rows: [[1, 2, 3, 'a', 'g'.repeat(41), 'c']] },
      { ...good, rows: [[1, 2, 3, 'a', 'b', 'c'.repeat(21)]] },
      { ...good, rows: [['1', 2, 3, 'a', 'b', 'c']] },
      { ...good, rows: [[1, 2, 3, 4, 'b', 'c']] },
    ];

    for (const item of hostile) {
      expect(cleanResult(item)).toEqual({ ok: false, reason: 'failed' });
    }

    // Over 256 KB JSON using escaped control characters inside max-length strings.
    const escaped40 = '\u0001'.repeat(40); // 6 JSON bytes per char = 240 bytes
    const escaped20 = '\u0001'.repeat(20);
    const wideNum = -1.2345678901234567e100; // 24 JSON bytes each
    const fatRows = Array.from({ length: 400 }, () => [wideNum, wideNum, wideNum, escaped40, escaped40, escaped20]);
    const fatCandidate = { ok: true, kind: 'v2', from: 'hub.xsyd.top', rows: fatRows };
    expect(Buffer.from(JSON.stringify(fatCandidate), 'utf8').length).toBeGreaterThan(MAX_RESULT_BYTES);
    expect(cleanResult(fatCandidate)).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('switch-runner protocol: cleanProgress and formatProgress', () => {
  it('rebuilds valid progress snapshots and formats them cleanly', () => {
    expect(PROGRESS_PAGES).toEqual(['-', 'start', 'spare']);
    const raw = {
      page: 'spare',
      clicks: 4,
      start: [-0, 5100, null],
      spare: [75400, 80100, MAX_PROGRESS_MS],
    };
    const cleaned = cleanProgress(raw);
    expect(cleaned).toEqual({
      page: 'spare',
      clicks: 4,
      start: [0, 5100, null],
      spare: [75400, 80100, MAX_PROGRESS_MS],
    });
    expect(cleaned).not.toBe(raw);
    expect(cleaned!.start).not.toBe(raw.start);
    expect(cleaned!.spare).not.toBe(raw.spare);
    expect(formatProgress(cleaned)).toBe(`page=spare clicks=4 start=0,5100,- spare=75400,80100,${MAX_PROGRESS_MS}`);

    const startOnly = cleanProgress({ page: 'start', clicks: MAX_PROGRESS_CLICKS, start: [820, 5100, 9900], spare: null });
    expect(formatProgress(startOnly)).toBe(`page=start clicks=${MAX_PROGRESS_CLICKS} start=820,5100,9900`);

    const none = cleanProgress({ page: '-', clicks: 0, start: [null, null, null], spare: null });
    expect(formatProgress(none)).toBe('page=- clicks=0 start=-,-,-');
    expect(formatProgress(null)).toBe('');
  });

  it('rejects hostile progress inputs: extra keys, old hub name, strings, NaN, negative, huge, bad page, __proto__', () => {
    const valid = { page: 'start', clicks: 1, start: [100, 200, null], spare: null };
    const hostile: unknown[] = [
      null,
      undefined,
      'start',
      [],
      Object.create(null),
      { ...valid, extra: 1 },
      { page: 'start', clicks: 1, start: [100, 200, null] },
      { ...valid, page: 'hub' },
      { page: 'start', clicks: 1, hub: [100, 200, null], spare: null },
      { page: 'hub', clicks: 1, hub: [100, 200, null], spare: null },
      { ...valid, page: 'other' },
      { ...valid, page: '' },
      { ...valid, page: 123 },
      { ...valid, clicks: '1' },
      { ...valid, clicks: Number.NaN },
      { ...valid, clicks: Infinity },
      { ...valid, clicks: 1.5 },
      { ...valid, clicks: -1 },
      { ...valid, clicks: MAX_PROGRESS_CLICKS + 1 },
      { ...valid, start: ['100', 200, null] },
      { ...valid, start: [Number.NaN, 200, null] },
      { ...valid, start: [Infinity, 200, null] },
      { ...valid, start: [1.5, 200, null] },
      { ...valid, start: [-1, 200, null] },
      { ...valid, start: [MAX_PROGRESS_MS + 1, 200, null] },
      { ...valid, start: [100, 200] },
      { ...valid, start: [100, 200, null, 0] },
      { ...valid, start: [undefined, null, null] },
      { ...valid, spare: undefined },
      { ...valid, spare: [100, 200] },
      { ...valid, spare: [-1, null, null] },
      { ...valid, spare: [MAX_PROGRESS_MS + 1, null, null] },
      { ...valid, spare: ['75400', null, null] },
      JSON.parse('{"page":"start","clicks":0,"start":[null,null,null],"spare":null,"__proto__":{"polluted":true}}'),
    ];
    for (const item of hostile) {
      expect(cleanProgress(item), JSON.stringify(item)).toBeNull();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
