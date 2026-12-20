import { shallowRef } from 'vue';

export const zhTexts = shallowRef<Readonly<Record<string, string>> | null>(null);

let inFlight: Promise<boolean> | null = null;

/** True while the Chinese text chunk is being fetched (used by chunkGuard to avoid double-reporting). */
export function isZhLoading(): boolean {
  return inFlight !== null;
}

/** Lazy-loads the Simplified Chinese dictionary chunk. Resolves false on failure (never rejects); concurrent calls share one import. */
export function loadZh(): Promise<boolean> {
  if (zhTexts.value !== null) return Promise.resolve(true);
  if (inFlight) return inFlight;
  inFlight = import('./zh')
    .then((mod) => {
      if (!mod?.zh) return false;
      zhTexts.value = mod.zh;
      return true;
    })
    .catch(() => false)
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}
