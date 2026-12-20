import { describe, expect, it } from 'vitest';
import { vi, t, type MessageKey } from '../src/i18n/vi';
import { en } from '../src/i18n/en';
import { zh } from '../src/i18n/zh';
import { locale, plural, setLocale } from '../src/i18n/locale';

function getPlaceholders(str: string): { all: string[]; value: string[] } {
  const all = new Set<string>();
  const value = new Set<string>();
  for (const [, name, pluralSpec] of str.matchAll(/\{(\w+)(?:\|([^}]*))?\}/g)) {
    all.add(name);
    // Plain `{x}` or `{n|# one|# other}` renders the value; `{n|one|other}` without `#` is English-only grammatical agreement.
    if (pluralSpec === undefined || pluralSpec.includes('#')) value.add(name);
  }
  return { all: [...all].sort(), value: [...value].sort() };
}

describe('i18n', () => {
  it.each([
    ['en', en],
    ['zh', zh],
  ] as const)('%s has the exact same key set as vi and every value is non-empty', (loc, table) => {
    const viKeys = Object.keys(vi) as MessageKey[];
    const tableKeys = Object.keys(table);
    expect(viKeys.length).toBeGreaterThan(0);

    const missing = viKeys.filter((k) => !(k in table));
    const extra = tableKeys.filter((k) => !(k in vi));
    expect(missing, `Missing ${loc} translations`).toEqual([]);
    expect(extra, `Extra ${loc} translations`).toEqual([]);

    for (const key of viKeys) {
      const val = (table as Record<string, string>)[key];
      expect(typeof val, `Non-string ${loc} translation for "${key}"`).toBe('string');
      expect(val.trim().length, `Empty ${loc} translation for "${key}"`).toBeGreaterThan(0);
    }
  });

  it.each([
    ['en', en],
    ['zh', zh],
  ] as const)('placeholders in each %s string match the vi string placeholders', (loc, table) => {
    const viKeys = Object.keys(vi) as MessageKey[];
    for (const key of viKeys) {
      const viVal = vi[key];
      const val = (table as Record<string, string>)[key];
      const viP = getPlaceholders(viVal);
      const locP = getPlaceholders(val);
      for (const name of viP.all) {
        expect(
          locP.all,
          `Missing placeholder "${name}" in ${loc} "${key}" (vi: ${viVal}, ${loc}: ${val})`,
        ).toContain(name);
      }
      for (const name of locP.value) {
        expect(
          viP.all,
          `Extra placeholder "${name}" in ${loc} "${key}" (vi: ${viVal}, ${loc}: ${val})`,
        ).toContain(name);
      }
      for (const [, , spec] of val.matchAll(/\{(\w+)\|([^}]*)\}/g)) {
        expect(spec.split('|'), `Malformed plural in "${key}" (${loc}: ${val})`).toHaveLength(2);
      }
    }
  });

  it('every zh plural spec has two equal-meaning (identical) forms because Intl.PluralRules("zh") always picks "other"', () => {
    const divergent: string[] = [];
    for (const [key, val] of Object.entries(zh)) {
      for (const [full, , spec] of val.matchAll(/\{(\w+)\|([^}]*)\}/g)) {
        const parts = spec.split('|');
        if (parts.length !== 2 || parts[0] !== parts[1]) {
          divergent.push(`${key}: ${full} in "${val}"`);
        }
      }
    }
    expect(divergent).toEqual([]);
  });

  it('switching locale changes t() output', async () => {
    await setLocale('vi');
    expect(locale.value).toBe('vi');
    expect(t('nav.configure')).toBe('Cấu hình');
    expect(t('device.renamed', { name: 'Gaming' })).toBe('Đã đổi tên profile thành “Gaming”.');

    await setLocale('en');
    expect(locale.value).toBe('en');
    expect(t('nav.configure')).toBe('Configure');
    expect(t('device.renamed', { name: 'Gaming' })).toBe('Renamed profile to “Gaming”.');

    await setLocale('zh');
    expect(locale.value).toBe('zh');
    expect(t('nav.configure')).toBe('配置');
    expect(t('device.renamed', { name: 'Gaming' })).toBe('已将配置重命名为「Gaming」。');

    await setLocale('vi');
    expect(t('nav.configure')).toBe('Cấu hình');
  });

  it('picks plural forms in English and uses the single form in Vietnamese and Chinese', async () => {
    expect(plural(1, '# key', '# keys', 'en')).toBe('1 key');
    expect(plural(0, '# key', '# keys', 'en')).toBe('0 keys');
    expect(plural(5, '# key', '# keys', 'en')).toBe('5 keys');
    expect(plural(1, '# phím', '# phím', 'vi')).toBe('1 phím');
    expect(plural(1, '# 键', '# 键', 'zh')).toBe('1 键');
    expect(plural(0, '# 键', '# 键', 'zh')).toBe('0 键');
    expect(plural(5, '# 键', '# 键', 'zh')).toBe('5 键');

    await setLocale('en');
    expect(t('sel.count', { n: 1 })).toBe('1 key selected');
    expect(t('sel.count', { n: 3 })).toBe('3 keys selected');
    expect(t('perf.presetApplied', { name: 'Gaming', n: 1 })).toBe('Applied preset Gaming to 1 key.');

    await setLocale('zh');
    expect(t('sel.count', { n: 1 })).toBe('已选 1 键');
    expect(t('sel.count', { n: 3 })).toBe('已选 3 键');
    expect(t('perf.presetApplied', { name: 'Gaming', n: 1 })).toBe('已将预设 Gaming 应用到 1 个按键。');

    await setLocale('vi');
    expect(t('sel.count', { n: 1 })).toBe('1 phím đã chọn');
  });
});
