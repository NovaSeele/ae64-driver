// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cleanResult, MAX_REQUEST_BYTES, MAX_RESULT_BYTES, parseRequest } from '../server/switch-runner/lib/protocol.mjs';

describe('switch-runner protocol: parseRequest', () => {
  it('accepts valid requests with axisList null, empty, and up to 60 bytes', () => {
    expect(parseRequest('{"board":"00300009","vidPid":"1ca63009","axisList":null}\n')).toEqual({
      ok: true,
      request: { board: '00300009', vidPid: '1ca63009', axisList: null },
    });

    const sixty = Array.from({ length: 60 }, (_, i) => i);
    expect(parseRequest(JSON.stringify({ board: '0030000a', vidPid: '1ca6300a', axisList: sixty }) + '\r\n')).toEqual({
      ok: true,
      request: { board: '0030000a', vidPid: '1ca6300a', axisList: sixty },
    });

    expect(parseRequest(JSON.stringify({ board: 'deadbeef', vidPid: '00000000', axisList: [] }))).toEqual({
      ok: true,
      request: { board: 'deadbeef', vidPid: '00000000', axisList: [] },
    });

    expect(parseRequest('{"board":"00300009","vidPid":"1ca63009","axisList":[-0,255]}')).toEqual({
      ok: true,
      request: { board: '00300009', vidPid: '1ca63009', axisList: [0, 255] },
    });
  });

  it('rejects hostile inputs: extra keys, __proto__, wrong types, bad hex, all-zero board', () => {
    const cases: unknown[] = [
      null,
      123,
      '',
      '\n',
      'not-json',
      '[]',
      'null',
      '{"board":"00300009","vidPid":"1ca63009","axisList":null,"extra":1}',
      '{"board":"00300009","vidPid":"1ca63009","axisList":null,"__proto__":{"polluted":true}}',
      '{"board":"00300009","vidPid":"1ca63009"}',
      '{"board":"00000000","vidPid":"1ca63009","axisList":null}',
      '{"board":"0030000A","vidPid":"1ca63009","axisList":null}',
      '{"board":"00300009","vidPid":"1CA63009","axisList":null}',
      '{"board":"0030009","vidPid":"1ca63009","axisList":null}',
      '{"board":12345678,"vidPid":"1ca63009","axisList":null}',
      '{"board":"00300009","vidPid":123,"axisList":null}',
      '{"board":"00300009","vidPid":"1ca63009","axisList":"01"}',
      '{"board":"00300009","vidPid":"1ca63009","axisList":{}}',
    ];
    for (const input of cases) {
      expect(parseRequest(input), String(input)).toEqual({ ok: false, reason: 'bad_request' });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects invalid axisList values: 61 ids, 256, -1, 1.5, non-numbers', () => {
    const base = { board: '00300009', vidPid: '1ca63009' };
    expect(parseRequest(JSON.stringify({ ...base, axisList: Array(61).fill(1) }))).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(JSON.stringify({ ...base, axisList: [256] }))).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(JSON.stringify({ ...base, axisList: [-1] }))).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(JSON.stringify({ ...base, axisList: [1.5] }))).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(JSON.stringify({ ...base, axisList: ['1'] }))).toEqual({ ok: false, reason: 'bad_request' });
    expect(parseRequest(JSON.stringify({ ...base, axisList: [null] }))).toEqual({ ok: false, reason: 'bad_request' });
  });

  it('rejects requests over 4 KB and multi-line inputs', () => {
    const utf8Bytes = (s: string) => Buffer.from(s, 'utf8').length;
    const valid = '{"board":"00300009","vidPid":"1ca63009","axisList":null}';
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
