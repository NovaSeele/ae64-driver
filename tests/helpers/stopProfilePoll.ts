// Test-harness helpers to keep device.ts's idle profile-poll setInterval from
// firing behind a test's back (and creating useMkbwStore() via calibration -> performance)
// and to disconnect every Pinia's device store when a test creates multiple Pinias.
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { vi } from 'vitest';
import { useDeviceStore } from '../../src/stores/device';

/** Fake only setInterval/clearInterval so watchKeyboardProfile() never ticks on wall-clock time. */
export function fakeProfilePollInterval(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
}

export interface PiniaTracker {
  readonly pinias: readonly Pinia[];
  /** Create a fresh Pinia, track it for cleanup, and make it active. */
  freshPinia(): Pinia;
  /** Track an already-created Pinia so disconnectAll() disconnects its device store too. */
  trackPinia(pinia: Pinia): Pinia;
  /** Disconnect every connected device store across all tracked Pinias and clear the list. */
  disconnectAll(): Promise<void>;
}

export function createPiniaTracker(): PiniaTracker {
  const pinias: Pinia[] = [];

  function freshPinia(): Pinia {
    const pinia = createPinia();
    pinias.push(pinia);
    setActivePinia(pinia);
    return pinia;
  }

  function trackPinia(pinia: Pinia): Pinia {
    pinias.push(pinia);
    return pinia;
  }

  async function disconnectAll(): Promise<void> {
    const list = pinias.splice(0);
    for (const pinia of list) {
      if (!('device' in pinia.state.value)) continue;
      try {
        setActivePinia(pinia);
        const device = useDeviceStore(pinia);
        if (device.transport) await device.disconnect({ flush: false });
      } catch {
        // ignore cleanup errors on already-closed mocks
      }
    }
  }

  return { pinias, freshPinia, trackPinia, disconnectAll };
}
