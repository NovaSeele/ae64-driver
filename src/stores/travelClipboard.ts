// In-memory clipboard for copying travel values between keys on the same connection (QOL-1 §4).
// Never persisted to storage; survives paste, tab/page changes and profile switches; dropped on disconnect or new connection.
import { defineStore } from 'pinia';
import { shallowRef, watch } from 'vue';
import { pickTravelValues } from '../data/travelCopy';
import type { TravelValues } from '../data/travelCopy';
import { useDeviceStore } from './device';

export type TravelCopySource =
  | { kind: 'key'; legend: string }
  | { kind: 'keys'; count: number };

export interface TravelCopy {
  values: TravelValues;
  source: TravelCopySource;
}

export const useTravelClipboardStore = defineStore('travelClipboard', () => {
  const item = shallowRef<TravelCopy | null>(null);
  const device = useDeviceStore();

  function clear(): void {
    item.value = null;
  }

  function copy(values: TravelValues, source: TravelCopySource): void {
    item.value = {
      values: pickTravelValues(values),
      source: source.kind === 'key' ? { kind: 'key', legend: source.legend } : { kind: 'keys', count: source.count },
    };
  }

  // Drop the copy when the keyboard disconnects or another connection starts, even while TravelTab is unmounted.
  watch(
    () => [device.connection, device.connected] as const,
    ([conn, connected], [prevConn]) => {
      if (conn !== prevConn || !connected) clear();
    },
    { flush: 'sync' },
  );

  return { item, copy, clear };
});
