// Per-request raw reply capture over `Ae64Transport.onPacketRaw` (DESIGN v6.49 F-G-5 / v6.49a).
// Matches the call's outgoing command prefix (`expectedOut`) and captures the paired `'in'` frame only when
// it echoes every echoed address byte of `expectedOut` into closure-local state. Unmatched `'in'` frames
// are ignored so capture keeps waiting; interleaved callers' frames can never clear or overwrite the match.
import type { Ae64Transport } from '../protocol';

/** Number of leading bytes of `expectedOut` that replies echo at bytes `0..n-1`. */
export function echoedPrefixLength(expectedOut: readonly number[]): number {
  // `06 01 r c 00` echoes bytes 0–3 only; reply byte 4 is the key's advanced `mode` (codec.ts decodeAdvanced).
  if (expectedOut.length >= 4 && expectedOut[0] === 0x06 && expectedOut[1] === 0x01) return 4;
  return expectedOut.length;
}

/** True when `bytes` echoes every echoed header/address byte of `expectedOut`. */
export function replyEchoesPrefix(expectedOut: readonly number[], bytes: ArrayLike<number>): boolean {
  const n = echoedPrefixLength(expectedOut);
  if (n < 2 || bytes.length < n) return false;
  for (let i = 0; i < n; i++) {
    if (bytes[i] !== expectedOut[i]) return false;
  }
  return true;
}

export async function captureRawReply<T>(
  t: Pick<Ae64Transport, 'onPacketRaw'>,
  expectedOut: readonly number[],
  fn: () => Promise<T>,
): Promise<{ value: T; raw: Uint8Array }> {
  let armed = false;
  let reply: Uint8Array | null = null;
  const off = t.onPacketRaw((dir, bytes) => {
    if (reply !== null) return;
    if (dir === 'out') {
      armed = expectedOut.length >= 2
        && bytes.length >= expectedOut.length
        && expectedOut.every((b, i) => bytes[i] === b);
    } else if (dir === 'in' && armed) {
      if (replyEchoesPrefix(expectedOut, bytes)) {
        reply = Uint8Array.from(bytes);
        armed = false;
        off();
      } else if (bytes.length === 0) {
        // Empty `'in'` is BaseTransport.request()'s error/timeout marker, not a reply frame.
        armed = false;
      }
      // Non-empty reply whose echoed address does not match: keep waiting.
    }
  });
  try {
    const value = await fn();
    return { value, raw: reply ?? new Uint8Array(0) };
  } finally {
    off();
  }
}
