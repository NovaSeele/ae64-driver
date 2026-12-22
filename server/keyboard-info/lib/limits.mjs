// Per-address daily rate limiter (in memory only, keyed by HMAC under random per-start salt).

import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

function parseIPv4(addr) {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function parseIPv6Groups(addr) {
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIPv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        const n = parseInt(tok, 16);
        if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null;
        out.push(n);
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array(fill).fill(0), ...right];
}

/**
 * Validate and normalize an IP address from X-KBI-Addr:
 * - IPv4 -> canonical dotted quad `v4:a.b.c.d`
 * - IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:yyyy) -> same `v4:a.b.c.d`
 * - IPv6 -> /64 prefix `v6:xxxx:xxxx:xxxx:xxxx`
 * - Anything else -> null
 */
export function normalizeAddr(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
  if (/\s/.test(raw) || raw.includes('%')) return null;

  const family = isIP(raw);
  if (family === 4) {
    const v4 = parseIPv4(raw);
    if (!v4) return null;
    return `v4:${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;
  }
  if (family === 6) {
    const g = parseIPv6Groups(raw);
    if (!g) return null;
    // IPv4-mapped IPv6 (::ffff:0:0/96) counts under its IPv4 address.
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return `v4:${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    }
    return (
      'v6:' +
      g[0].toString(16).padStart(4, '0') +
      ':' +
      g[1].toString(16).padStart(4, '0') +
      ':' +
      g[2].toString(16).padStart(4, '0') +
      ':' +
      g[3].toString(16).padStart(4, '0')
    );
  }
  return null;
}

export function utcDayString(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

export function secondsUntilNextUtcDay(tsMs) {
  const d = new Date(tsMs);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - tsMs) / 1000));
}

export function createDailyLimiter({
  maxPerDay = 30,
  maxEntries = 10_000,
  now = () => Date.now(),
} = {}) {
  const salt = randomBytes(32);
  const counts = new Map();
  let currentDay = utcDayString(now());

  function keyFor(normalizedAddr) {
    return createHmac('sha256', salt).update(normalizedAddr).digest('base64url');
  }

  function rollover(tsMs) {
    const day = utcDayString(tsMs);
    if (day !== currentDay) {
      counts.clear();
      currentDay = day;
    }
  }

  return {
    /**
     * Consume one request slot for a normalized address.
     * Returns `{ allowed: true }` or `{ allowed: false, retryAfter }`.
     */
    consume(normalizedAddr) {
      const tsMs = now();
      rollover(tsMs);
      const key = keyFor(normalizedAddr);
      const existing = counts.get(key) ?? 0;
      if (existing >= maxPerDay) {
        return { allowed: false, retryAfter: secondsUntilNextUtcDay(tsMs) };
      }
      if (existing === 0 && counts.size >= maxEntries) {
        // Evict the oldest key to keep memory strictly bounded.
        const oldestKey = counts.keys().next().value;
        if (oldestKey !== undefined) counts.delete(oldestKey);
      }
      counts.set(key, existing + 1);
      return { allowed: true };
    },
    get size() {
      return counts.size;
    },
  };
}
