// Guards for Simplified Chinese (zh) dictionary texts (2026-12-21-chinese-locale/TESTS.md §3).
import { describe, expect, it } from 'vitest';
import { zh } from '../src/i18n/zh';
import type { MessageKey } from '../src/i18n/vi';

const CJK = /[\u3400-\u9fff]/;
const VI_LETTER = /[ăâđêôơưĂÂĐÊÔƠƯàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;

const VI_ALLOWED_KEYS = new Set<MessageKey>(['lang.vi', 'tt.lang.vi', 'lang.switch']);

/** Keys whose zh value intentionally has no Chinese characters, grouped by reason. */
const NO_CHINESE_GROUPS: Record<string, readonly MessageKey[]> = {
  'brand, language, theme, OS and demo model names': [
    'app.name',
    'help.title',
    'lang.vi',
    'lang.en',
    'tt.lang.en',
    'tt.lang.vi',
    'theme.nord',
    'theme.dracula',
    'settings.systemModeWin',
    'settings.systemModeMac',
    'device.demoMax',
    'device.demoPro',
    'device.demoXinput',
  ],
  'kept technical terms, abbreviations and layer/key labels': [
    'sel.wasd',
    'ui.hex',
    'keymap.layerFn1',
    'keymap.layerFn2',
    'keymap.layerFn3',
    'diagnostics.featUsb',
    'diagnostics.featUsb3',
    'perf.metricRt',
    'perf.modeRt',
    'perf.rt',
    'perf.showsRtTag',
    'ov.statRt',
    'perf.presetGamingDesc',
    'perf.presetSensitiveDesc',
    'advanced.typeSOCD',
    'advanced.typeRS',
    'advanced.shortDKS',
    'advanced.shortMPT',
    'advanced.shortSOCD',
    'advanced.shortRS',
    'gp.tXinput',
    'gp.tHid',
  ],
  'units, numeric/ID tags and unit templates': [
    'live.pPct',
    'calibration.keyAdc',
    'sw.idMeta',
    'gp.protocol',
    'fw.s3.bytes',
    'ov.actRange',
    'ov.actOne',
    'perf.presetUserMeta',
    'lighting.ledLabel',
  ],
  'pure placeholders and punctuation separators': [
    'sync.dropped',
    'keymap.factoryItem',
    'advanced.histSave',
    'advanced.listSep',
    'gp.dir',
    'mkbw.banner.announce',
  ],
};

const NO_CHINESE_ALLOWED = new Set<MessageKey>(Object.values(NO_CHINESE_GROUPS).flat());

const ASCII_PUNC_NEXT_TO_CJK = /[\u3400-\u9fff][,;:!?()]|[,;:!?()][\u3400-\u9fff]/;
const NO_SPACE_CJK_LATIN_OR_DIGIT = /[\u3400-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u3400-\u9fff]/;
// A placeholder may hold Chinese text, so the punctuation beside it is Chinese too.
const ASCII_PUNC_NEXT_TO_PLACEHOLDER = /\}[,;:!?]|[,;:!?]\{/;
/** Keys whose placeholders beside Latin punctuation only ever hold numbers. */
const NUMBER_PAIR_KEYS = new Set<MessageKey>(['gp.vizLabel']);
// 按 is for a key of the keyboard; a button on the screen is 点击「…」.
const PRESS_A_BUTTON = /(?:按下?|点)「|按(?:一次|下方|此|该|这个)?按钮/;
const SPACE_NEXT_TO_CJK_PUNC = /\s[，。：；？！、]|[，。：；？！、]\s/;

function expandPluralForms(s: string): [string, string] {
  const one = s.replace(/\{(\w+)\|([^|}]*)\|([^}]*)\}/g, (_, _n, a: string) => a.replace(/#/g, '1'));
  const other = s.replace(/\{(\w+)\|([^|}]*)\|([^}]*)\}/g, (_, _n, _a: string, b: string) => b.replace(/#/g, '2'));
  return [one, other];
}

describe('zh dictionary text guards', () => {
  it('contains no Vietnamese letters except lang.vi, tt.lang.vi, lang.switch (and the tone example in tt.how)', () => {
    const hits: string[] = [];
    for (const [k, raw] of Object.entries(zh)) {
      const key = k as MessageKey;
      if (VI_ALLOWED_KEYS.has(key)) continue;
      // tt.how illustrates Vietnamese old/new tone placement with "(hoà / hòa)" in both en and zh.
      const val = key === 'tt.how' ? raw.replace('（hoà / hòa）', '') : raw;
      if (VI_LETTER.test(val)) hits.push(`${key}: ${raw}`);
    }
    expect(hits).toEqual([]);
    expect(zh['tt.how']).toContain('（hoà / hòa）');
  });

  it('every zh value has a Chinese character except the explicit allowlist, and no allowlisted key has Chinese', () => {
    const missingChinese: string[] = [];
    for (const [k, val] of Object.entries(zh)) {
      const key = k as MessageKey;
      if (!CJK.test(val) && !NO_CHINESE_ALLOWED.has(key)) {
        missingChinese.push(`${key}: ${val}`);
      }
    }
    expect(missingChinese).toEqual([]);

    const staleAllowlist: string[] = [];
    for (const key of NO_CHINESE_ALLOWED) {
      const val = zh[key];
      if (val === undefined) staleAllowlist.push(`${key}: missing from zh`);
      else if (CJK.test(val)) staleAllowlist.push(`${key}: already has Chinese (${val})`);
    }
    expect(staleAllowlist).toEqual([]);
  });

  it('follows Chinese punctuation and CJK–Latin/digit spacing rules (no "...", no ASCII punc next to CJK, spaces around Latin/digits, no space next to CJK punc)', () => {
    const hits: string[] = [];
    for (const [key, val] of Object.entries(zh)) {
      if (val.includes('...')) hits.push(`${key} [use …]: ${val}`);
      const [one, other] = expandPluralForms(val);
      const forms = one === other ? [one] : [one, other];
      for (const p of forms) {
        if (ASCII_PUNC_NEXT_TO_CJK.test(p)) hits.push(`${key} [ASCII punctuation next to Chinese]: ${val}`);
        if (NO_SPACE_CJK_LATIN_OR_DIGIT.test(p)) hits.push(`${key} [missing space between Chinese and Latin/digit]: ${val}`);
        if (SPACE_NEXT_TO_CJK_PUNC.test(p)) hits.push(`${key} [space next to Chinese punctuation]: ${val}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('puts no Latin punctuation beside a placeholder, except between two numbers', () => {
    const hits = Object.entries(zh)
      .filter(([key, val]) => ASCII_PUNC_NEXT_TO_PLACEHOLDER.test(val) && !NUMBER_PAIR_KEYS.has(key as MessageKey))
      .map(([key, val]) => `${key}: ${val}`);
    expect(hits).toEqual([]);
    for (const key of NUMBER_PAIR_KEYS) expect(zh[key], `${key} needs no exception`).toMatch(ASCII_PUNC_NEXT_TO_PLACEHOLDER);
  });

  it('tells the user to 点击 a button on the screen, never to 按 it', () => {
    const hits = Object.entries(zh).filter(([, val]) => PRESS_A_BUTTON.test(val)).map(([key, val]) => `${key}: ${val}`);
    expect(hits).toEqual([]);
  });

  it('never uses "恢复出厂" in any zh text (especially never in a button or action the app offers)', () => {
    const hits: string[] = [];
    for (const [key, val] of Object.entries(zh)) {
      if (val.includes('恢复出厂')) hits.push(`${key}: ${val}`);
    }
    expect(hits).toEqual([]);
  });
});
