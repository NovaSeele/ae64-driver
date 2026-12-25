// CODE-BRIEF-WALL (§2.1, §2.2, §2.5, §4): every bare-page text element and standalone control carries `wall-plate`
// or a scoped `:root[data-wall]` rule, the shared rules live under `:root[data-wall]` in themes.css only, and the
// pre-WALL per-file plate copies / colour overrides are gone.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from '@vue/compiler-sfc';

const read = (p: string) => readFileSync(resolve(p), 'utf8').replace(/\r\n/g, '\n');

function sfcParts(file: string): { template: string; style: string } {
  const { descriptor } = parse(read(file));
  return {
    template: descriptor.template?.content ?? '',
    style: descriptor.styles.map((s) => s.content).join('\n'),
  };
}

/** Match opening tags, allowing `>` inside quoted Vue attribute expressions (e.g. `v-if="n > 0"`). */
const OPEN_TAG_RE = /<[A-Za-z](?:[^>"']|"[^"]*"|'[^']*')*>/g;

/** True when `template` has an opening tag with class/component `target` that also carries `wall-plate`. */
function templateHasWallPlate(template: string, target: string): boolean {
  const tags = template.match(OPEN_TAG_RE) ?? [];
  return tags.some((tag) => {
    const hasPlate = /\bwall-plate\b/.test(tag);
    if (!hasPlate) return false;
    if (/^[A-Z]/.test(target)) return new RegExp(`^<${target}\\b`).test(tag);
    const cls = tag.match(/\bclass="([^"]*)"/)?.[1] ?? '';
    return cls.split(/\s+/).includes(target);
  });
}

/** Bare-page elements that carry the shared `wall-plate` class in their template. */
const PLATE_ELEMENTS: [string, string][] = [
  ['src/pages/OverviewPage.vue', 'ovk__titles'],
  ['src/pages/OverviewPage.vue', 'ovk__loading'],
  ['src/pages/OverviewPage.vue', 'ovk__shows'],
  ['src/pages/OverviewPage.vue', 'ovl__title'],
  ['src/pages/OverviewPage.vue', 'ovd'],
  ['src/pages/PerformancePage.vue', 'ph__line'],
  ['src/components/keyboard/SelectionBar.vue', 'sb'],
  ['src/components/performance/TravelTab.vue', 'MkbwPageLine'],
  ['src/components/performance/TravelTab.vue', 'loading'],
  ['src/components/performance/TravelTab.vue', 'fst'],
  ['src/components/performance/TravelTab.vue', 'fst__desc'],
  ['src/components/performance/TravelTab.vue', 'kept'],
  ['src/components/advanced/AdvancedTab.vue', 'MkbwPageLine'],
  ['src/components/calibration/CalibrationView.vue', 'aside'],
  ['src/components/live/TestTab.vue', 'kbfoot'],
  ['src/components/live/TestTab.vue', 'ktrow'],
  ['src/components/live/TestTab.vue', 'start'],
  ['src/components/live/TestTab.vue', 'status'],
  ['src/pages/ProfilesPage.vue', 'pf__head'],
  ['src/pages/ProfilesPage.vue', 'MkbwPageLine'],
  ['src/pages/TypingPage.vue', 'tt__top'],
  ['src/pages/KeymapPage.vue', 'km-warn'],
  ['src/pages/KeymapPage.vue', 'MkbwPageLine'],
  ['src/pages/MacroPage.vue', 'head'],
  ['src/pages/LightingPage.vue', 'wb__bar'],
  ['src/pages/LightingPage.vue', 'MkbwPageLine'],
  ['src/pages/LightingPage.vue', 'sb'],
  ['src/pages/LightingPage.vue', 'fx-try'],
  ['src/pages/SettingsPage.vue', 'settings-warn'],
  ['src/pages/SettingsPage.vue', 'settings-loading'],
  ['src/pages/SwitchListPage.vue', 'swlp__back'],
  ['src/pages/FirmwarePage.vue', 'fw-head'],
  ['src/pages/FirmwarePage.vue', 'fw-ax-warn'],
  ['src/pages/FirmwarePage.vue', 'fw-ax-same'],
];

/** Elements backed by a `:root[data-wall]` style rule (panel, standalone button, warn-border plate, or focus ring). */
const WALL_STYLE_RULES: [string, string][] = [
  ['src/components/shell/ConnectScreen.vue', '.cs__card'],
  ['src/components/shell/MkbwPageLine.vue', '.mkbw-line--warn.wall-plate::before'],
  ['src/components/switch/FeatureSwitch.vue', '.feat__opt:disabled'],
  ['src/components/performance/CustomSwitchForm.vue', '.csw-dot:focus-visible'],
  ['src/pages/KeymapPage.vue', '.kaside__restore'],
  ['src/pages/LightingPage.vue', '.led:focus-visible'],
];

describe('WALL plates and wallpaper-only styles', () => {
  it.each(PLATE_ELEMENTS)('%s carries wall-plate on %s', (file, cls) => {
    const { template } = sfcParts(file);
    expect(templateHasWallPlate(template, cls), `${file} -> ${cls}`).toBe(true);
  });

  it.each(WALL_STYLE_RULES)('%s defines a :root[data-wall] rule for %s', (file, selector) => {
    const { style } = sfcParts(file);
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`:root\\[data-wall\\][^\\{]*${escaped}[^\\{]*\\{`);
    expect(style, `${file} -> ${selector}`).toMatch(re);
  });

  it('themes.css defines --tint-base (transparent by default, var(--bg-2) under data-wall) and uses it in all five *-soft tokens', () => {
    const css = read('src/styles/themes.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const shared = css.match(/:root,\s*\[data-theme\]\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(shared).toMatch(/--tint-base:\s*transparent;/);
    for (const tok of ['--acc-soft', '--ok-soft', '--warn-soft', '--danger-soft', '--info-soft']) {
      expect(shared, tok).toMatch(
        new RegExp(`${tok}:\\s*color-mix\\(in srgb,\\s*var\\(--[a-z]+\\)\\s+var\\(--soft-pct\\),\\s*var\\(--tint-base\\)\\);`),
      );
    }
    const wallBlocks = [...css.matchAll(/:root\[data-wall\]\s*\{([^}]*)\}/g)].map((m) => m[1]).join('\n');
    expect(wallBlocks).toMatch(/--tint-base:\s*var\(--bg-2\);/);
  });

  it('themes.css draws .wall-plate as one ::before box and keeps wallpaper rules under :root[data-wall] only', () => {
    const stripped = read('src/styles/themes.css').replace(/\/\*[\s\S]*?\*\//g, '');

    expect(stripped).toMatch(/--focus-ring:\s*0 0 0 2px var\(--acc\),\s*0 0 0 4px var\(--bg-0\);/);
    const posBlock = stripped.match(/:where\(:root\[data-wall\]\s+\.wall-plate\)\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(posBlock).toMatch(/position:\s*relative;/);
    expect(posBlock).not.toMatch(/\b(?:background|box-shadow|z-index|isolation)\s*:/);

    const beforeBlock = stripped.match(/:root\[data-wall\]\s+\.wall-plate::before\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(beforeBlock).toMatch(/content:\s*'';/);
    expect(beforeBlock).toMatch(/position:\s*absolute;/);
    expect(beforeBlock).toMatch(/inset:\s*-6px;/);
    expect(beforeBlock).toMatch(/z-index:\s*-1;/);
    expect(beforeBlock).toMatch(/border-radius:\s*calc\(var\(--r-control\)\s*\+\s*6px\);/);
    expect(beforeBlock).toMatch(/background:\s*var\(--panel\);/);
    expect(beforeBlock).toMatch(/pointer-events:\s*none;/);

    expect(stripped).not.toMatch(/\.wall-plate:focus-visible\b/);
    expect(stripped).toMatch(
      /:root\[data-wall\]\s+\.top\s*\{[^}]*background:\s*var\(--bg-0\);[^}]*backdrop-filter:\s*none;/,
    );
    expect(stripped).toMatch(
      /:root\[data-wall\]\s+\.main__scroll\s*\{[^}]*scrollbar-color:\s*var\(--bg-4\)\s+var\(--bg-1\);/,
    );

    // Every selector mentioning .wall-plate, .top or .main__scroll in themes.css must be scoped under :root[data-wall].
    for (const m of stripped.matchAll(/([^{}]+)\{[^}]*\}/g)) {
      const sel = m[1].trim();
      if (/\.(?:wall-plate|top|main__scroll)\b/.test(sel)) {
        expect(sel, sel).toMatch(/^(?::where\()?:root\[data-wall\](?:\s|$)/);
      }
    }
  });

  it('old per-file plate copies, data-wall text overrides, and redundant tint overrides are removed', () => {
    expect(sfcParts('src/pages/OverviewPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.ovk__shows\s*\{[^}]*background:/);
    // its plate is painted above the keyboard's shadow (the legend colours need the plain panel)
    expect(sfcParts('src/pages/OverviewPage.vue').style).toMatch(/:root\[data-wall\]\s+\.ovk__shows\s*\{\s*z-index:\s*0;/);
    expect(sfcParts('src/pages/LightingPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.sb\b/);
    expect(sfcParts('src/pages/LightingPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.wb\s*>\s*\.lighting-notice\b/);
    expect(sfcParts('src/components/keyboard/SelectionBar.vue').style).not.toMatch(/:root\[data-wall\]\s+\.sb\b/);
    expect(sfcParts('src/components/live/TestTab.vue').style).not.toMatch(/:root\[data-wall\]\s+\.kbfoot\b/);
    expect(sfcParts('src/pages/SettingsPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.settings-warn\b/);
    expect(sfcParts('src/components/shell/MkbwPageLine.vue').style).not.toMatch(/:root\[data-wall\]\s+\.mkbw-line\s*\{/);
    expect(sfcParts('src/pages/MacroPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.warn-note\b/);
    expect(sfcParts('src/pages/ProfilesPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.pfs__lock\b/);
    expect(sfcParts('src/pages/KeymapPage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.km-(?:alert|factory)\b/);
    expect(sfcParts('src/components/performance/TravelTab.vue').style).not.toMatch(/:root\[data-wall\]\s+\.ro-note\b/);
    expect(sfcParts('src/components/advanced/AdvancedTab.vue').style).not.toMatch(/:root\[data-wall\]\s+\.ro-note\b/);
    expect(sfcParts('src/pages/FirmwarePage.vue').style).not.toMatch(/:root\[data-wall\]\s+\.fw-other\b/);
  });

  it('Calibration: the lines beside the keyboard are centred on their plate, only over a wallpaper', () => {
    const { style } = sfcParts('src/components/calibration/CalibrationView.vue');
    expect(style).toMatch(/\n\.aside \{[^}]*align-items: flex-start;/);
    expect(style).toContain('\n:root[data-wall] .aside { align-items: center; }');
  });

  it('disabled controls fade less over a wallpaper, and as before without one', () => {
    const rows: [string, string, string, string][] = [
      ['src/components/ui/Button.vue', '.btn:disabled', '0.45', '0.56'],
      ['src/components/ui/Switch.vue', '.sw--disabled', '0.45', '0.56'],
      ['src/components/ui/NumberField.vue', '.nf--disabled', '0.45', '0.56'],
      ['src/components/ui/Segmented.vue', '.seg--disabled', '0.45', '0.56'],
      ['src/components/keyboard/SelectionBar.vue', ".sb__grp .btn[aria-disabled='true']", '0.45', '0.56'],
      ['src/pages/LightingPage.vue', '.col__body:disabled', '0.55', '0.66'],
      ['src/components/performance/TravelEditor.vue', '.te--disabled', '0.5', '0.6'],
    ];
    for (const [file, sel, plain, wall] of rows) {
      const { style } = sfcParts(file);
      expect(style, file).toContain(`\n${sel} { opacity: ${plain};`);
      expect(style, file).toContain(`\n:root[data-wall] ${sel} { opacity: ${wall};`);
    }
  });

  it('CustomSwitchForm .csw-dot:focus-visible shows its ring both with and without wallpaper', () => {
    const { style } = sfcParts('src/components/performance/CustomSwitchForm.vue');
    expect(style).toMatch(/\.csw-dot:focus-visible\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--bg-2\),\s*0 0 0 4px var\(--acc\);/);
    expect(style).toMatch(
      /:root\[data-wall\]\s+\.csw-dot:focus-visible\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--bg-2\),\s*0 0 0 4px var\(--acc\),\s*0 0 0 6px var\(--bg-0\);/,
    );
  });

  it('in-card elements do not get a double plate (Settings rgbSleep, Profiles compare head, Keymap dialog warnings)', () => {
    const settingsTpl = sfcParts('src/pages/SettingsPage.vue').template;
    expect(settingsTpl).toMatch(/<MkbwPageLine\s+kind="rgbSleep"\s*\/>/);

    const profilesTpl = sfcParts('src/pages/ProfilesPage.vue').template;
    const pfHeads = profilesTpl.match(/<div[^>]*class="[^"]*\bpf__head\b[^"]*"[^>]*>/g) ?? [];
    expect(pfHeads).toHaveLength(2);
    expect(pfHeads[0]).toContain('wall-plate');
    expect(pfHeads[1]).not.toContain('wall-plate');

    const keymapTpl = sfcParts('src/pages/KeymapPage.vue').template;
    const kmWarns = (keymapTpl.match(OPEN_TAG_RE) ?? []).filter((tag) => /^<p\b/.test(tag) && /\bclass="[^"]*\bkm-warn\b/.test(tag));
    expect(kmWarns.filter((x) => x.includes('wall-plate'))).toHaveLength(3);
    expect(kmWarns.filter((x) => !x.includes('wall-plate'))).toHaveLength(2);
  });

  it('TypingPage wraps .tt__head and .tt-opts in one .tt__top.wall-plate', () => {
    const tpl = sfcParts('src/pages/TypingPage.vue').template;
    const m = tpl.match(/<div class="tt__top wall-plate">([\s\S]*?)<Card\b/);
    expect(m, '.tt__top.wall-plate wrapper').not.toBeNull();
    expect(m![1]).toContain('class="tt__head"');
    expect(m![1]).toContain('class="tt-opts"');
    expect(m![1]).not.toContain('wall-plate');
  });
});
