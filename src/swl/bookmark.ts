// Builds the bookmarklet (`javascript:` URL) and plain console code from bookmark.src.js (SWL step 3 §2).
import bookmarkSource from './bookmark.src.js?raw';
import { PRODUCTION_RETURN_TO } from './types';

export interface BookmarkTexts {
  noKeyboard: string;
  noList: string;
}

export interface BookmarkOptions {
  returnTo?: string;
  token: string;
  texts: BookmarkTexts;
}

/** Removes full-line `//` comments and line breaks (CRLF-tolerant) from bookmark.src.js. */
function minifySource(src: string): string {
  return src
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('//'))
    .join(' ');
}

const MINIFIED_TEMPLATE = minifySource(bookmarkSource);

/** Safely serialises a string as a JS string literal (escaping U+2028/U+2029 as well). */
function jsString(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Return address for the bookmarklet: production URL on desktop, location.origin + base path on web. */
export function defaultReturnTo(): string {
  if (typeof __DESKTOP__ !== 'undefined' && __DESKTOP__) {
    return PRODUCTION_RETURN_TO;
  }
  if (typeof location === 'undefined' || !location.origin || location.origin === 'null') {
    return PRODUCTION_RETURN_TO;
  }
  const basePath = (location.pathname || '/').replace(/[^/]*$/, '');
  return `${location.origin}${basePath || '/'}`;
}

/** Plain minified JS code for pasting into the browser console on the maker's page. */
export function buildBookmarkCode(opts: BookmarkOptions): string {
  const returnTo = (opts.returnTo ?? defaultReturnTo()).split('#', 1)[0];
  return MINIFIED_TEMPLATE
    .replace('__RETURN_TO__', () => jsString(returnTo))
    .replace('__TOKEN__', () => jsString(opts.token))
    .replace('__MSG_NO_KEYBOARD__', () => jsString(opts.texts.noKeyboard))
    .replace('__MSG_NO_LIST__', () => jsString(opts.texts.noList));
}

/** `javascript:` bookmarklet href (`encodeURIComponent` encoded). */
export function buildBookmark(opts: BookmarkOptions): string {
  return `javascript:${encodeURIComponent(buildBookmarkCode(opts))}`;
}
