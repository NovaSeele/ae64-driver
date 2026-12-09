// Development-only H4 hardware-check seam (`window.__mkbwH4`; DESIGN §17 v6.46 / v6.46b, RG10).
// Loaded by `stores/mkbw.ts` via dynamic `import('./mkbwH4')` only inside `import.meta.env.MODE === 'development'`.
import { BaseTransport, SAVE_GROUP } from '../protocol';
import type { KeyPos, Performance } from '../protocol';
import type { WriteKind } from '../protocol/genericWrite';
import { t as tr } from '../i18n/vi';
import { useDeviceStore } from './device';
import { genericReleaseFor } from './performance';
import { armDevVerifyFail, useSyncStore } from './sync';
import type { BatchOutcome, SyncJob } from './sync';

export interface MkbwH4Deps {
  refusalReason: (kind?: WriteKind) => string;
  isRestoreRunning: () => boolean;
  getActiveKbKey: () => string | null;
  clearStopRecords: () => boolean;
  perfRecordEqual: (a: Performance, b: Performance) => boolean;
}

export type MkbwH4WriteResult =
  | { ok: true; before: Performance; written: Performance; readBack: Performance }
  | { ok: false; reason: string };

export interface MkbwH4Seam {
  writeNoCommit: (row: number, col: number, mm: number) => Promise<MkbwH4WriteResult>;
  mismatchNext: () => void;
  clearStop: () => boolean;
}

export function createMkbwH4(deps: MkbwH4Deps): MkbwH4Seam {
  const device = useDeviceStore();
  const sync = useSyncStore();

  async function writeNoCommit(row: number, col: number, mm: number): Promise<MkbwH4WriteResult> {
    const startConn = device.connection;
    const startTransport = device.transport;

    const earlyRefusal = sync.enqueueRefusal();
    if (earlyRefusal !== null) return { ok: false, reason: earlyRefusal };

    if (typeof mm !== 'number' || !Number.isFinite(mm)) {
      return { ok: false, reason: 'mm must be a finite number' };
    }
    const stepUm = Math.round(device.rtPrecision * 1000);
    if (!(stepUm > 0)) {
      return { ok: false, reason: 'travel step unknown' };
    }
    const um = Math.round(mm * 1000);
    if (Math.abs(mm * 1000 - um) >= 1e-6 || um % stepUm !== 0) {
      return { ok: false, reason: `mm is not on the travel step ${stepUm / 1000}` };
    }
    const targetMm = um / 1000;

    let gateConn = startConn;
    let gateTransport = startTransport;
    let gateKbKey: string | null = null;
    let gateProfile = 0;

    try {
      return await sync.runGenericExclusive(
        () => {
          if (
            device.connection !== startConn
            || (startTransport !== null && (!device.connected || device.transport !== startTransport))
          ) {
            return tr('sync.lost');
          }
          const refused = sync.enqueueRefusal();
          if (refused !== null) return refused;
          if (device.support !== 'generic' || !(device.transport instanceof BaseTransport) || !device.canWrite('perf')) {
            return deps.refusalReason('perf');
          }
          const cell = device.keys.find((k) => k.row === row && k.col === col);
          if (!cell) return `no key at ${row},${col}`;
          gateConn = device.connection;
          gateTransport = device.transport;
          gateKbKey = deps.getActiveKbKey();
          gateProfile = device.activeProfile;
          return null;
        },
        async () => {
          const pos: KeyPos = { row, col };
          const before = await device.withTransport((t) => t.getPerformance(pos));
          if (
            device.connection !== gateConn
            || !device.connected
            || device.transport !== gateTransport
            || deps.getActiveKbKey() !== gateKbKey
            || device.activeProfile !== gateProfile
          ) {
            return { ok: false, reason: tr('sync.lost') };
          }
          const written: Performance = {
            ...before,
            normalPress: targetMm,
            normalRelease: genericReleaseFor(before, targetMm),
          };
          let readBack: Performance | null = null;
          const job: SyncJob = {
            key: `h4:perf:${row},${col}`,
            group: SAVE_GROUP.PERFORMANCE,
            profile: gateProfile,
            kind: 'perf',
            label: `H4 travel ${row},${col}`,
            targets: [{ target: `perf:${row},${col}`, before }],
            write: async (t) => { await t.setPerformance(pos, written); },
            verify: async (t) => {
              readBack = await t.getPerformance(pos);
              return deps.perfRecordEqual(readBack, written);
            },
          };
          const outcome: BatchOutcome = { reported: false, text: '', source: 'other' };
          const ok = await sync.runGenericBatch([job], { skipCommit: true, outcome });
          if (!ok || !readBack) {
            return { ok: false, reason: outcome.text || tr('sync.error') };
          }
          return { ok: true, before, written, readBack };
        },
      );
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  function mismatchNext(): void {
    armDevVerifyFail(device.connection);
  }

  function clearStop(): boolean {
    if (!device.connected || device.support !== 'generic') return false;
    if (sync.busy() || deps.isRestoreRunning()) return false;
    return deps.clearStopRecords();
  }

  return { writeNoCommit, mismatchNext, clearStop };
}
