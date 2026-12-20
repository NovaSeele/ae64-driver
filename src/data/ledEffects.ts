// Lighting effect names as recorded on a real AE64 Max (framebuffer captures, palette 0 and 1). The UI number is the
// firmware mode + 1. Only `sure` names are shown: a provisional or unknown effect keeps its number alone, and so does the
// Pro's #20 (never captured). Display only; nothing here is ever written to the keyboard.
import type { Locale } from '../i18n/locale';

export interface LedEffect {
  /** UI number (mode + 1). */
  n: number;
  vi?: string;
  en?: string;
  zh?: string;
  /** Extra tooltip line per locale. */
  hint?: Record<Locale, string>;
  sure: boolean;
}

/** Lighting area: 0 = keys, 1 = edge strip. */
export type LedEffectArea = 0 | 1;

const reactive: Pick<LedEffect, 'hint' | 'sure'> = {
  hint: { vi: 'Sáng khi bạn gõ phím', en: 'Lights up as you type', zh: '打字时亮起' },
  sure: true,
};

const KEYS: LedEffect[] = [
  { n: 1, vi: 'Tĩnh', en: 'Static', zh: '静态', sure: true },
  { n: 2, vi: 'Sóng ngang', en: 'Horizontal wave', zh: '横向波浪', sure: true },
  { n: 3, vi: 'Sóng dọc', en: 'Vertical wave', zh: '纵向波浪', sure: true },
  { n: 4, vi: 'Gợn sóng', en: 'Ripple', zh: '涟漪', sure: true },
  { n: 5, vi: 'Xoáy', en: 'Spiral', zh: '螺旋', sure: true },
  { n: 6, sure: false },
  { n: 7, sure: false },
  { n: 8, vi: 'Thở', en: 'Breathing', zh: '呼吸', sure: true },
  { n: 9, sure: false },
  { n: 10, vi: 'Quét màu', en: 'Color wipe', zh: '颜色擦除', sure: true },
  { n: 11, vi: 'Sóng cong', en: 'Arc wave', zh: '弧形波浪', sure: true },
  { n: 12, vi: 'Sóng sin', en: 'Sine wave', zh: '正弦波', sure: true },
  { n: 13, vi: 'Màu ngẫu nhiên', en: 'Random colors', zh: '随机颜色', sure: true },
  { n: 14, vi: 'Lấp lánh', en: 'Twinkle', zh: '闪烁', sure: true },
  { n: 15, vi: 'Sao sáng', en: 'Starlight', zh: '星光', sure: true },
  { n: 16, vi: 'Đốm nảy', en: 'Bouncing glow', zh: '弹跳光斑', sure: true }, // a soft glow sliding along the diagonal (FXP §6)
  { n: 17, vi: 'Phản hồi khi gõ', en: 'Reactive', zh: '按键响应', ...reactive }, // never captured: the pressed key (inferred)
  { n: 18, vi: 'Phản hồi lan', en: 'Reactive spread', zh: '按键响应扩散', ...reactive }, // a block around the pressed key
  { n: 19, vi: 'Phản hồi hàng', en: 'Reactive row', zh: '按键响应整行', ...reactive }, // the pressed key's row
];

const STRIP: LedEffect[] = [
  { n: 1, vi: 'Tĩnh', en: 'Static', zh: '静态', sure: true },
  { n: 2, vi: 'Chạy vòng', en: 'Chase', zh: '追逐', sure: true },
  { n: 3, vi: 'Thở', en: 'Breathing', zh: '呼吸', sure: true },
  { n: 4, vi: 'Sóng đối xứng', en: 'Mirrored wave', zh: '对称波浪', sure: true },
  { n: 5, vi: 'Đuổi đối xứng', en: 'Mirrored chase', zh: '对称追逐', sure: true },
];

/** Per board ID (hex, as in 01 02) and area. The Pro's #1–19 are taken to match the Max; its #20 is unknown. */
export const LED_EFFECTS: Readonly<Record<string, Readonly<Record<LedEffectArea, readonly LedEffect[]>>>> = {
  '0030000d': { 0: KEYS, 1: STRIP },
  '0030000a': { 0: [...KEYS, { n: 20, sure: false }], 1: STRIP },
};

function find(boardIdHex: string | undefined, area: LedEffectArea, n: number): LedEffect | undefined {
  const e = LED_EFFECTS[(boardIdHex ?? '').toLowerCase()]?.[area].find((x) => x.n === n);
  return e?.sure ? e : undefined;
}

/** The recorded name of effect `n` (UI number), or null when it is not sure or unknown. */
export function effectName(boardIdHex: string | undefined, area: LedEffectArea, n: number, locale: Locale): string | null {
  const e = find(boardIdHex, area, n);
  return e?.[locale] ?? null;
}

/** The extra tooltip line of effect `n`, or null. */
export function effectHint(boardIdHex: string | undefined, area: LedEffectArea, n: number, locale: Locale): string | null {
  return find(boardIdHex, area, n)?.hint?.[locale] ?? null;
}

/** Effect `n` (UI number) is one whose look is known: it gets an icon, a moving picture and a preview (FXP §8). */
export function effectKnown(boardIdHex: string | undefined, area: LedEffectArea, n: number): boolean {
  return !!find(boardIdHex, area, n);
}
