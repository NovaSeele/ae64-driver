// Untrusted text cleaning shared with the server (CONTRACT §1).
// Removes lone surrogates, C0/C1 controls, DEL, invisible/bidi/format/tag characters,
// collapses whitespace runs, trims, then cuts to UTF-16 length without splitting a surrogate pair and trims again.

const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const STRIP_CHARS = /[\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;

export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string' || !(max > 0)) return '';
  const limit = Math.trunc(max);
  let s = v
    .replace(LONE_SURROGATES, '')
    .replace(STRIP_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > limit) {
    let end = limit;
    if (end > 0) {
      const code = s.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    s = s.slice(0, end).trim();
  }
  return s;
}
