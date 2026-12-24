// SWL step 3: bookmarklet build, minification, execution in fake maker pages (jsdom), and privacy guards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBookmark, buildBookmarkCode, defaultReturnTo } from '../src/swl/bookmark';
import { parseReturned } from '../src/swl/parse';
import { MAKER_URLS, PRODUCTION_RETURN_TO } from '../src/swl/types';

const TEXTS = {
  noKeyboard: 'Chưa thấy bàn phím. Kết nối bàn phím trên trang này rồi bấm lại.',
  noList: 'Mở trang chọn switch trên trang này rồi bấm lại.',
};
const TOKEN = '0123456789abcdef0123456789abcdef';

interface FakeAxisRow {
  axis_name: string;
  type_name_en?: string;
  type_name?: string;
  axis_color?: string;
  aixsDetail: Array<{ axis_id: number; axis_range_max: number; axis_coefficient: number }>;
}

function makeRow(id: number, r: number, c: number, name: string, groupEn?: string, groupZh?: string, color = '#dbfdcd'): FakeAxisRow {
  return {
    axis_name: name,
    ...(groupEn !== undefined ? { type_name_en: groupEn } : {}),
    ...(groupZh !== undefined ? { type_name: groupZh } : {}),
    axis_color: color,
    aixsDetail: [{ axis_id: id, axis_range_max: r, axis_coefficient: c }],
  };
}

/** Runs a built `javascript:` URL in an isolated fake page context (jsdom document + mocked location/alert/performance). */
function runBookmarkUrl(
  href: string,
  env: {
    host?: string;
    piniaState?: Record<string, unknown>;
    resourceUrls?: string[];
  } = {},
) {
  expect(href.startsWith('javascript:')).toBe(true);
  const code = decodeURIComponent(href.slice('javascript:'.length));

  document.body.innerHTML = '<div id="app"></div>';
  if (env.piniaState !== undefined) {
    const appEl = document.getElementById('app') as HTMLElement & { __vue_app__?: unknown };
    appEl.__vue_app__ = {
      config: {
        globalProperties: {
          $pinia: { state: { value: env.piniaState } },
        },
      },
    };
  }

  const assigned: string[] = [];
  const alerts: string[] = [];
  const fakeLocation = {
    host: env.host ?? 'hub.xsyd.top',
    assign: vi.fn((url: string) => {
      assigned.push(url);
    }),
  };
  const fakePerf = {
    getEntriesByType: vi.fn((type: string) =>
      type === 'resource' ? (env.resourceUrls ?? []).map((name) => ({ name })) : [],
    ),
  };
  const fakeAlert = vi.fn((msg: string) => {
    alerts.push(msg);
  });

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('bookmark must never call fetch');
  });

  const fn = new Function('document', 'location', 'performance', 'alert', code);
  const ret = fn(document, fakeLocation, fakePerf, fakeAlert);

  return { assigned, alerts, ret, fetchSpy };
}

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('bookmark builder (bookmark.ts)', () => {
  it('exports the maker URLs and chooses production returnTo on desktop, origin + base path on web', () => {
    expect(MAKER_URLS).toEqual({
      main: 'https://v2-dev.xsyd.top/connect',
      backup: 'https://hub.xsyd.top/',
    });

    vi.stubGlobal('__DESKTOP__', true);
    expect(defaultReturnTo()).toBe(PRODUCTION_RETURN_TO);

    vi.stubGlobal('__DESKTOP__', false);
    const webRet = defaultReturnTo();
    expect(webRet.startsWith(location.origin)).toBe(true);
    expect(webRet.endsWith('/')).toBe(true);
  });

  it('minifies without comments or line breaks and safely escapes hostile text placeholders', () => {
    const hostileTexts = {
      noKeyboard: 'Quote " \' \\ \n $& </script> 测试\u2028ok',
      noList: 'Line1\r\nLine2 `backtick` $$',
    };
    const code = buildBookmarkCode({
      returnTo: 'https://everdriver.novaseele.com/#ignored-hash',
      token: TOKEN,
      texts: hostileTexts,
    });
    expect(code).not.toContain('\n');
    expect(code).not.toContain('\r');
    expect(code).not.toContain('__RETURN_TO__');
    expect(code).not.toContain('__TOKEN__');
    expect(code).not.toContain('__MSG_NO_KEYBOARD__');
    expect(code).not.toContain('__MSG_NO_LIST__');
    expect(code).not.toContain('ignored-hash');

    const href = buildBookmark({
      returnTo: 'https://everdriver.novaseele.com/',
      token: TOKEN,
      texts: hostileTexts,
    });
    expect(href).toBe(`javascript:${encodeURIComponent(code)}`);

    // Running it with no keyboard shows the exact hostile text uncorrupted.
    const res = runBookmarkUrl(href, { piniaState: {} });
    expect(res.alerts).toEqual([hostileTexts.noKeyboard]);
    expect(res.assigned).toEqual([]);
    expect(res.ret).toBeUndefined();
  });
});

describe('built bookmarklet executed in fake maker pages (jsdom)', () => {
  const href = buildBookmark({
    returnTo: 'https://everdriver.novaseele.com/',
    token: TOKEN,
    texts: TEXTS,
  });

  it('page shape A (hub.xsyd.top): picks biggest aixsDetail array over smaller grouped copies, reads device.info.boardId and isAxisStatus', () => {
    const r1 = makeRow(4112, 3430, 22800, '磁玉轴', 'GATERON', '佳达隆', '#dbfdcd');
    const r2 = makeRow(8208, 3420, 20500, '万磁王', 'TTC', '正牌科电', '#fb4848');
    const r3 = makeRow(18560, 3600, 20224, '星瞳轴', 'Other', '其它', '#ffffff');

    const res = runBookmarkUrl(href, {
      host: 'hub.xsyd.top',
      piniaState: {
        device: { info: { boardId: 0x0030000b } },
        performance: {
          isAxisStatus: 'v2',
          groupedSmall: [r1],
          axisList: [r1, r2, r3],
        },
      },
    });

    expect(res.alerts).toEqual([]);
    expect(res.fetchSpy).not.toHaveBeenCalled();
    expect(res.assigned).toHaveLength(1);
    const url = res.assigned[0];
    expect(url.startsWith('https://everdriver.novaseele.com/#swl=')).toBe(true);

    const parsed = parseReturned(decodeURIComponent(url.split('#swl=')[1]));
    expect(parsed).toEqual({
      kind: 'list',
      board: '0030000b',
      from: 'hub.xsyd.top',
      listKind: 'v2',
      token: TOKEN,
      rows: [
        { id: 4112, rangeUm: 3430, coefficient: 22800, name: '磁玉轴', group: 'GATERON', color: '#dbfdcd' },
        { id: 8208, rangeUm: 3420, coefficient: 20500, name: '万磁王', group: 'TTC', color: '#fb4848' },
        { id: 18560, rangeUm: 3600, coefficient: 20224, name: '星瞳轴', group: 'Other', color: '#ffffff' },
      ],
    });
  });

  it('page shape B (v2-dev.xsyd.top): reads board_id from resource URL when boardId missing, uses type_name fallback, finds allAxisListV2', () => {
    const r1 = makeRow(4128, 3390, 20000, '磁玉Pro', '', '佳达隆', '#adfb8c');
    const res = runBookmarkUrl(href, {
      host: 'v2-dev.xsyd.top',
      piniaState: {
        performance: {
          isAxisStatus: 'v2',
          allAxisListV2: [r1],
        },
      },
      resourceUrls: [
        'https://v2-dev.xsyd.top/api/v1/getAxisListV3?board_id=0030009F&lang=en',
      ],
    });

    expect(res.alerts).toEqual([]);
    expect(res.assigned).toHaveLength(1);
    const parsed = parseReturned(decodeURIComponent(res.assigned[0].split('#swl=')[1]));
    expect(parsed).toEqual({
      kind: 'list',
      board: '0030009f',
      from: 'v2-dev.xsyd.top',
      listKind: 'v2',
      token: TOKEN,
      rows: [
        { id: 4128, rangeUm: 3390, coefficient: 20000, name: '磁玉Pro', group: '佳达隆', color: '#adfb8c' },
      ],
    });
  });

  it('v1 fixed list: sends kind "v1" with the rows', () => {
    const res = runBookmarkUrl(href, {
      host: 'hub.xsyd.top',
      piniaState: {
        device: { info: { boardId: 0x00400001 } },
        performance: {
          isAxisStatus: 'v1',
          axisList: [makeRow(1, 3400, 20000, 'Fixed Switch', 'Other')],
        },
      },
    });
    expect(res.alerts).toEqual([]);
    const parsed = parseReturned(decodeURIComponent(res.assigned[0].split('#swl=')[1]));
    expect(parsed.kind).toBe('list');
    if (parsed.kind === 'list') {
      expect(parsed.listKind).toBe('v1');
      expect(parsed.board).toBe('00400001');
      expect(parsed.rows).toHaveLength(1);
    }
  });

  it('no keyboard connected (absent or boardId 0): alerts noKeyboard and does not navigate', () => {
    const r1 = runBookmarkUrl(href, { piniaState: {} });
    expect(r1.alerts).toEqual([TEXTS.noKeyboard]);
    expect(r1.assigned).toEqual([]);

    const r2 = runBookmarkUrl(href, {
      piniaState: { device: { info: { boardId: 0 } } },
    });
    expect(r2.alerts).toEqual([TEXTS.noKeyboard]);
    expect(r2.assigned).toEqual([]);
  });

  it('board present, no list, and never requested getAxisList: alerts noList and does not navigate', () => {
    const res = runBookmarkUrl(href, {
      piniaState: {
        device: { info: { boardId: 0x0030000b } },
        performance: { axisList: [] },
      },
      resourceUrls: ['https://hub.xsyd.top/api/device/info?board_id=0030000b'],
    });
    expect(res.alerts).toEqual([TEXTS.noList]);
    expect(res.assigned).toEqual([]);
  });

  it('board present, requested getAxisList, but foreign shape (no aixsDetail): returns everdriver.switch-shape/1 with store/key names only', () => {
    const res = runBookmarkUrl(href, {
      host: 'other.maker.example',
      piniaState: {
        device: { info: { boardId: 0x0030000c, sn: 'SECRET_SN_VALUE' } },
        switches: { catalog: [{ id: 1, label: 'VALUE_MUST_NOT_LEAK' }], mode: 'CUSTOM_VALUE' },
      },
      resourceUrls: ['https://other.maker.example/api/getAxisListV3?board_id=0030000c'],
    });

    expect(res.alerts).toEqual([]);
    expect(res.assigned).toHaveLength(1);
    const url = res.assigned[0];
    expect(url).not.toContain('VALUE_MUST_NOT_LEAK');
    expect(url).not.toContain('CUSTOM_VALUE');
    expect(url).not.toContain('SECRET_SN_VALUE');

    const parsed = parseReturned(decodeURIComponent(url.split('#swl=')[1]));
    expect(parsed).toEqual({
      kind: 'shape',
      board: '0030000c',
      from: 'other.maker.example',
      token: TOKEN,
      names: Object.assign(Object.create(null), {
        device: ['info'],
        switches: ['catalog', 'mode'],
      }),
    });
  });

  it('cuts names to 40 chars and caps at 400 rows', () => {
    const many = Array.from({ length: 420 }, (_, i) =>
      makeRow(0x1000 + i, 3400, 20000, `Switch_${i}_${'x'.repeat(60)}`, `Group_${'g'.repeat(60)}`, '', '#112233'),
    );
    const res = runBookmarkUrl(href, {
      piniaState: {
        device: { info: { boardId: 0x0030000b } },
        performance: { isAxisStatus: 'v2', axisList: many },
      },
    });
    const parsed = parseReturned(decodeURIComponent(res.assigned[0].split('#swl=')[1]));
    expect(parsed.kind).toBe('list');
    if (parsed.kind === 'list') {
      expect(parsed.rows).toHaveLength(400);
      expect(parsed.rows[0].name.length).toBe(40);
      expect(parsed.rows[0].group.length).toBe(40);
    }
  });

  it('never reads or leaks markers in account/user/auth/token/login/cookie stores, sn/serial/key/headers fields, cookies, or storage', () => {
    const MARKERS = {
      account: 'MARKER_ACCOUNT_SECRET_1',
      user: 'MARKER_USER_SECRET_2',
      auth: 'MARKER_AUTH_SECRET_3',
      sn: 'MARKER_DEVICE_SN_4',
      serial: 'MARKER_SERIAL_5',
      apiKey: 'MARKER_API_KEY_6',
      headers: 'MARKER_HEADERS_7',
      cookie: 'MARKER_COOKIE_8',
      local: 'MARKER_LOCAL_STORAGE_9',
      session: 'MARKER_SESSION_STORAGE_10',
    };

    document.cookie = `sid=${MARKERS.cookie}`;
    localStorage.setItem('maker_auth', MARKERS.local);
    sessionStorage.setItem('maker_sess', MARKERS.session);

    const touched: string[] = [];
    const piniaState: Record<string, unknown> = {
      device: {
        info: {
          boardId: 0x0030000b,
          get sn() { touched.push('sn'); return MARKERS.sn; },
          get serial() { touched.push('serial'); return MARKERS.serial; },
        },
      },
      performance: {
        isAxisStatus: 'v2',
        get apiKey() { touched.push('apiKey'); return MARKERS.apiKey; },
        get headers() { touched.push('headers'); return { Authorization: MARKERS.headers }; },
        axisList: [makeRow(4112, 3430, 22800, 'Jade', 'GATERON')],
      },
      get account() { touched.push('account'); return { email: MARKERS.account }; },
      get user() { touched.push('user'); return { name: MARKERS.user }; },
      get auth() { touched.push('auth'); return { bearer: MARKERS.auth }; },
    };

    // Test both list path and shape path
    const listRes = runBookmarkUrl(href, { piniaState });
    expect(listRes.assigned).toHaveLength(1);
    expect(touched).toEqual([]);
    for (const [label, marker] of Object.entries(MARKERS)) {
      expect(listRes.assigned[0], `list leaked ${label}`).not.toContain(marker);
    }

    // Now test shape path too (empty axisList + getAxisList resource entry)
    (piniaState.performance as Record<string, unknown>).axisList = [];
    const shapeRes = runBookmarkUrl(href, {
      piniaState,
      resourceUrls: ['https://hub.xsyd.top/api/getAxisListV3?board_id=0030000b'],
    });
    expect(shapeRes.assigned).toHaveLength(1);
    expect(touched).toEqual([]);
    for (const [label, marker] of Object.entries(MARKERS)) {
      expect(shapeRes.assigned[0], `shape leaked ${label}`).not.toContain(marker);
    }
    const decodedShape = decodeURIComponent(shapeRes.assigned[0].split('#swl=')[1]);
    expect(decodedShape).not.toContain('account');
    expect(decodedShape).not.toContain('apiKey');
    expect(decodedShape).not.toContain('headers');
  });
});
