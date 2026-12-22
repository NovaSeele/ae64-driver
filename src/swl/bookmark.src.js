// EverDriver switch-list bookmarklet (SWL step 3).
// Runs in the maker's web page when clicked by the user.
// Reads only the Pinia switch list the page already loaded, isAxisStatus, and the board id.
// Never reads device.info.sn, auth/user/account/token/login/cookie/key/serial/header fields, cookies or storage. Sends no request.
(() => {
  const RETURN_TO = __RETURN_TO__;
  const TOKEN = __TOKEN__;
  const MSG_NO_KEYBOARD = __MSG_NO_KEYBOARD__;
  const MSG_NO_LIST = __MSG_NO_LIST__;
  const SKIP = /auth|user|account|token|login|cookie|key$|^sn$|serial|header/i;
  const seen = new WeakSet();
  const found = [];
  const names = Object.create(null);
  const app = [...document.querySelectorAll('*')].find((e) => e.__vue_app__)?.__vue_app__;
  const state = app?.config?.globalProperties?.$pinia?.state?.value ?? {};
  const isRow = (o) => Boolean(o && typeof o === 'object' && Array.isArray(o.aixsDetail) && o.aixsDetail.length > 0 && o.aixsDetail[0] && typeof o.aixsDetail[0] === 'object');
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 6 || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      if (v.length && v.every(isRow)) { found.push(v); return; }
      v.slice(0, 60).forEach((x) => walk(x, depth + 1));
      return;
    }
    for (const k of Object.keys(v).slice(0, 200)) {
      if (!SKIP.test(k)) walk(v[k], depth + 1);
    }
  };
  for (const store of Object.keys(state).slice(0, 60)) {
    if (SKIP.test(store)) continue;
    const sv = state[store];
    names[store] = sv && typeof sv === 'object' ? Object.keys(sv).filter((k) => !SKIP.test(k)).slice(0, 60) : [];
    walk(sv, 0);
  }
  const hex = (v) => {
    if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 0xffffffff) return v.toString(16).padStart(8, '0');
    if (typeof v === 'string' && /^[0-9a-f]{8}$/i.test(v) && v !== '00000000') return v.toLowerCase();
    return null;
  };
  const entries = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('resource') : [];
  const askedBoard = entries.map((e) => (typeof e?.name === 'string' ? /[?&]board_id=([0-9a-f]{8})\b/i.exec(e.name)?.[1] : null)).filter((b) => Boolean(b) && b !== '00000000').pop() ?? null;
  const askedAxisList = entries.some((e) => typeof e?.name === 'string' && /getAxisList/i.test(e.name));
  const board = (hex(state.device?.info?.boardId) ?? (askedBoard ? askedBoard.toLowerCase() : '')).toLowerCase();
  if (!board) { alert(MSG_NO_KEYBOARD); return; }
  const best = found.sort((a, b) => b.length - a.length)[0];
  if (!best && !askedAxisList) { alert(MSG_NO_LIST); return; }
  const text = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
  const body = best
    ? { s: 'everdriver.switch-list/1', t: TOKEN, board, from: location.host, kind: text(state.performance?.isAxisStatus, 20), rows: best.slice(0, 400).map((r) => { const a = r.aixsDetail[0]; return [a.axis_id, a.axis_range_max, a.axis_coefficient, text(r.axis_name, 40), text(r.type_name_en || r.type_name, 40), text(r.axis_color, 20)]; }) }
    : { s: 'everdriver.switch-shape/1', t: TOKEN, board, from: location.host, names };
  location.assign(RETURN_TO + '#swl=' + encodeURIComponent(JSON.stringify(body)));
})();
