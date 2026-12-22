// Text cleaning per KBI CONTRACT §1 (must match src/kbi/sanitize.ts).

const STRIP_BMP_RE =
  /[\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;

/**
 * Remove lone surrogates and Unicode tag characters (U+E0000-U+E007F).
 * Valid non-tag surrogate pairs are kept intact.
 */
function stripSurrogatesAndTags(input) {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < input.length) {
        const c2 = input.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = ((c - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          if (cp < 0xe0000 || cp > 0xe007f) {
            out += input[i] + input[i + 1];
          }
          i += 1;
          continue;
        }
      }
      // Lone high surrogate: drop.
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      // Lone low surrogate: drop.
      continue;
    }
    out += input[i];
  }
  return out;
}

/**
 * Clean untrusted text: remove lone surrogates, C0/C1 controls, DEL, bidi/invisible
 * format chars and tag chars; collapse whitespace runs to one space; trim; cut to
 * `max` UTF-16 code units without splitting a surrogate pair; trim again.
 * HTML is left as-is.
 */
export function cleanText(value, max = Infinity) {
  if (typeof value !== 'string' || !(max > 0)) return '';
  let s = stripSurrogatesAndTags(value).replace(STRIP_BMP_RE, '').replace(/\s+/g, ' ').trim();
  if (Number.isFinite(max) && s.length > max) {
    let end = Math.trunc(max);
    if (end > 0) {
      const last = s.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
    }
    s = s.slice(0, end).trim();
  }
  return s;
}

/** Recursively clean all string values inside a JSON-compatible structure (for safe CLI output). */
export function sanitizeJsonStrings(value) {
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) return value.map(sanitizeJsonStrings);
  if (value !== null && typeof value === 'object') {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      out[cleanText(k)] = sanitizeJsonStrings(v);
    }
    return out;
  }
  return value;
}
