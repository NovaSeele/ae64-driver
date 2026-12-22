// 128-bit per-browser token for recognising our own bookmark's return (SWL step 3 §2–3).
export const SWL_TOKEN_KEY = 'ae64:switch-list-token';

const TOKEN_RE = /^[0-9a-f]{32}$/;

let fallbackToken: string | null = null;

function generateToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Reads the existing token without creating one; returns null if none has been created yet. */
export function readSwitchListToken(): string | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(SWL_TOKEN_KEY);
      if (stored !== null && TOKEN_RE.test(stored)) return stored;
    }
  } catch {
    // Storage unavailable; fall back to page-load token if already generated.
  }
  return fallbackToken;
}

/** Returns this browser's 128-bit hex token, creating and persisting it on first use (page-load fallback on storage failure). */
export function getSwitchListToken(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(SWL_TOKEN_KEY);
      if (stored !== null && TOKEN_RE.test(stored)) return stored;
      const next = fallbackToken ?? generateToken();
      localStorage.setItem(SWL_TOKEN_KEY, next);
      fallbackToken = null;
      return next;
    }
  } catch {
    // Storage blocked or quota exceeded: keep a token for this page load only.
  }
  if (!fallbackToken) fallbackToken = generateToken();
  return fallbackToken;
}

/** True only when `candidate` equals this browser's token. */
export function matchesSwitchListToken(candidate: string | null | undefined): boolean {
  if (typeof candidate !== 'string' || !TOKEN_RE.test(candidate)) return false;
  const current = readSwitchListToken();
  if (!current || candidate.length !== current.length) return false;
  let diff = 0;
  for (let i = 0; i < current.length; i++) {
    diff |= current.charCodeAt(i) ^ candidate.charCodeAt(i);
  }
  return diff === 0;
}
