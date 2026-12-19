// Store for Lighting (area 0: keyboard keys, area 1: perimeter LED strip).
// Follows the per-key page pattern: load -> edit through history + sync -> verify by read-back.
import { defineStore } from 'pinia';
import { computed, markRaw, ref, shallowRef, watch } from 'vue';
import {
  LED_MATRIX_COLS, LED_MATRIX_ROWS, LED_RECORDS_PER_PACKET, LED_STRIP_COUNT, PALETTE_SIZE, SAVE_GROUP,
} from '../protocol';
import type {
  Ae64Transport, LedRecord, LightingAreaShape, LightingAreas, LightingBase, PaletteEntry, PhysicalKey,
} from '../protocol';
import { t as tr } from '../i18n/vi';
import { formatMessage, msg, toStoredMessage } from '../lib/readErrorText';
import type { MessageDesc, StoredMessage } from '../lib/readErrorText';
import { useDeviceStore } from './device';
import { useHistoryStore } from './history';
import { ledPageEqual, lightBaseEqual, paletteEqual, useMkbwStore } from './mkbw';
import { useSyncStore } from './sync';
import type { GenericJobTarget, SyncJob } from './sync';

export const LED_MATRIX_TOTAL = LED_MATRIX_ROWS * LED_MATRIX_COLS; // 126

/**
 * The latest live frame read from the keyboard: r, g, b per LED, 3 bytes each. Not reactive (the Lighting page paints it
 * outside Vue's render, LED60): the store overwrites it in place when a whole frame has been read.
 */
export interface LiveLedFrame {
  /** whole frames read so far (a counter for tests and measuring; changes with every frame) */
  seq: number;
  /** area 0 by matrix cell (row * 21 + col): only the packets that hold a key's LED are read, the rest stays 0 */
  keys: Uint8Array;
  /** area 1 (the edge strip) by LED index */
  strip: Uint8Array;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export function rgbToHex(c: { r: number; g: number; b: number }): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

export function hexToRgb(hex: string): RgbColor {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return { r: 0, g: 0, b: 0 };
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) };
}

/**
 * Returns matrix cell indices for key. On AE64, Space maps to 5 cells: [-2, -1, 0, 1, 2] around row 5, col 6.
 * On generic boards (DESIGN MKB §8.8, §10.3; mutant K3) and normal keys, each key maps to its single cell row * 21 + col.
 */
export function keyMatrixIndices(key: PhysicalKey, generic = false): number[] {
  if (!generic && key.name === 'Space') {
    return [-2, -1, 0, 1, 2]
      .map((off) => key.row * LED_MATRIX_COLS + (key.col + off))
      .filter((idx) => idx >= 0 && idx < LED_MATRIX_TOTAL);
  }
  return [key.row * LED_MATRIX_COLS + key.col];
}

const DEFAULT_BASE_0: LightingBase = {
  area: 0, open: true, openMode: 3, mode: 0, brightness: 80, speed: 50, direction: 0, paletteIndex: 0,
};

const DEFAULT_BASE_1: LightingBase = {
  area: 1, open: true, openMode: 1, mode: 0, brightness: 80, speed: 50, direction: 0, paletteIndex: 0,
};

export const useLightingStore = defineStore('lighting', () => {
  const device = useDeviceStore();
  const history = useHistoryStore();
  const sync = useSyncStore();

  const loading = ref(false);
  const loadError = ref<string | null>(null);
  const loadedProfile = ref<number | null>(null);

  // Area 0 (Keyboard)
  const area0Base = ref<LightingBase>({ ...DEFAULT_BASE_0 });
  const area0Palette = ref<PaletteEntry[]>([]);
  const area0Matrix = shallowRef<LedRecord[]>([]);
  const area0ModeCount = ref(19);

  // Area 1 (Strip)
  const area1Base = ref<LightingBase>({ ...DEFAULT_BASE_1 });
  const area1Palette = ref<PaletteEntry[]>([]);
  const area1Matrix = shallowRef<LedRecord[]>([]);
  const area1ModeCount = ref(5);

  // Generic area metadata from `02 08 00` (DESIGN MKB §10.1–§10.3).
  const areasInfo = shallowRef<LightingAreas | null>(null);
  const area0Available = ref(true);
  const area0Unsupported = ref(false);
  const area1Available = ref(true);
  const area1Unsupported = ref(false);

  const area0Shape = computed<LightingAreaShape | null>(() => areasInfo.value?.shapes.find((s) => s.id === 0) ?? null);
  const area1Shape = computed<LightingAreaShape | null>(() => areasInfo.value?.shapes.find((s) => s.id === 1) ?? null);
  const extraAreas = computed<{ id: number; modes: number; rows: number; cols: number }[]>(() => {
    const info = areasInfo.value;
    if (!info) return [];
    return info.shapes
      .map((s, i) => ({ ...s, modes: info.areas[i]?.modes ?? 0 }))
      .filter((s) => s.id >= 2);
  });
  const areasTruncated = computed(() => Boolean(areasInfo.value?.truncated));

  // Fresh hardware snapshots for verification & safety
  const freshBase = new Map<number, LightingBase>();
  const freshPalette = new Map<number, PaletteEntry[]>();
  const freshMatrix = new Map<number, LedRecord[]>();
  // Another keyboard (or the demo) was connected: nothing cached belongs to it (load() refetches; every
  // apply is refused until it has, because loadedProfile no longer matches).
  watch(() => device.connection, () => {
    area0ModeCount.value = 19; // the Max's counts until 02 08 00 of this keyboard has been read (the Pro has 20)
    area1ModeCount.value = 5;
    area0Matrix.value = [];
    area1Matrix.value = [];
    areasInfo.value = null;
    area0Available.value = true;
    area0Unsupported.value = false;
    area1Available.value = true;
    area1Unsupported.value = false;
    freshBase.clear();
    freshPalette.clear();
    freshMatrix.clear();
    loadedProfile.value = null;
    loadPromise = null; // a load of the old keyboard may still be running: a new load() must start fresh
    loading.value = false;
  }, { flush: 'sync' });

  // Live preview poller state
  const livePreview = ref(true);
  const liveFrame: LiveLedFrame = markRaw({
    seq: 0, keys: new Uint8Array(LED_MATRIX_TOTAL * 3), strip: new Uint8Array(LED_STRIP_COUNT * 3),
  });
  /** liveFrame holds a frame of this run of live preview (false again when it stops, is turned off or fails). */
  const liveHasFrame = ref(false);
  const polling = ref(false);
  /** The last live frame could not be read (cleared by the next good frame). */
  const liveError = ref(false);
  watch(livePreview, (on) => { if (!on) liveHasFrame.value = false; });
  watch(() => device.connection, () => { liveHasFrame.value = false; });

  let loadPromise: Promise<void> | null = null;
  let epochGen = 0;

  // Key custom color statuses
  const keyCustomColors = computed<Record<number, { custom: boolean; colorHex: string }>>(() => {
    const res: Record<number, { custom: boolean; colorHex: string }> = {};
    const matrix = area0Matrix.value;
    const isGeneric = device.support === 'generic';
    for (const key of device.keys) {
      const indices = keyMatrixIndices(key, isGeneric);
      if (!isGeneric && key.name === 'Space') {
        const records = indices.map((i) => matrix[i]).filter(Boolean);
        const custom = records.some((r) => r?.custom);
        const center = records[2] ?? records[0];
        res[key.id] = {
          custom,
          colorHex: center ? rgbToHex(center) : '#73f0c0',
        };
      } else {
        const rec = matrix[indices[0]];
        res[key.id] = {
          custom: Boolean(rec?.custom),
          colorHex: rec ? rgbToHex(rec) : '#73f0c0',
        };
      }
    }
    return res;
  });

  // Strip custom color statuses (AE64: 38 LEDs; generic: per-connection count from `02 08 00`, 0 is valid)
  const stripCustomColors = computed<{ custom: boolean; colorHex: string }[]>(() => {
    const matrix = area1Matrix.value;
    const count = device.support === 'generic'
      ? (device.transport?.ledCount(1) ?? matrix.length)
      : LED_STRIP_COUNT;
    return Array.from({ length: Math.max(0, count) }, (_, i) => {
      const rec = matrix[i];
      return {
        custom: Boolean(rec?.custom),
        colorHex: rec ? rgbToHex(rec) : '#73f0c0',
      };
    });
  });

  function keyById(id: number): PhysicalKey | undefined {
    return device.keys[id];
  }

  const isUnsupportedMatrix = (s: LightingAreaShape): boolean =>
    s.rows !== 1 && (s.rows === 0 || s.rows > LED_MATRIX_ROWS || s.cols > LED_MATRIX_COLS);

  // ------------------------------------------------------------------ Load
  function load(force = false): Promise<void> {
    if (loadPromise) return force ? loadPromise.then(() => load(true)) : loadPromise;
    const isGeneric = device.support === 'generic';
    if (!force && loadedProfile.value === device.activeProfile && (isGeneric ? areasInfo.value !== null : area0Matrix.value.length > 0)) {
      return Promise.resolve();
    }

    const gen = device.connection;
    const eg = epochGen;
    // v6.47c (P3A-4): taken before any read of this load; never instantiates the MKB-W store on AE64.
    const mark = device.support === 'generic' ? useMkbwStore().readMark() : null;
    let mine: Promise<void> | null = null;
    mine = (async () => {
      loading.value = true;
      loadError.value = null;
      const profile = device.activeProfile;
      try {
        await device.withTransport(async (t) => {
          if (device.support === 'generic') {
            const areas = await t.getLightingAreas();
            if (gen !== device.connection || eg !== epochGen || device.activeProfile !== profile) return;
            areasInfo.value = areas;
            freshBase.clear();
            freshPalette.clear();
            freshMatrix.clear();
            area0Available.value = false;
            area0Unsupported.value = false;
            area1Available.value = false;
            area1Unsupported.value = false;
            area0Palette.value = [];
            area0Matrix.value = [];
            area1Palette.value = [];
            area1Matrix.value = [];

            const readArea = async (id: 0 | 1) => {
              const idx = areas.shapes.findIndex((s) => s.id === id);
              if (idx < 0 || !device.connected || gen !== device.connection || eg !== epochGen || device.activeProfile !== profile) return;
              const shape = areas.shapes[idx];
              const modes = areas.areas[idx]?.modes ?? 0;
              if (id === 0) area0ModeCount.value = modes;
              else area1ModeCount.value = modes;

              if (isUnsupportedMatrix(shape)) {
                if (id === 0) area0Unsupported.value = true;
                else area1Unsupported.value = true;
                return;
              }
              let baseRec: LightingBase;
              try {
                baseRec = await t.getLightingBase(id);
              } catch {
                return; // unanswered area (e.g. gmiss area 1) is hidden without failing the page
              }
              if (gen !== device.connection || eg !== epochGen || device.activeProfile !== profile || !device.connected) return;
              const palRec = await t.getPalette(id).catch(() => [] as PaletteEntry[]);
              if (gen !== device.connection || eg !== epochGen || device.activeProfile !== profile || !device.connected) return;
              const matRec = await t.readLedMatrix(id).catch(() => [] as LedRecord[]);
              if (gen !== device.connection || eg !== epochGen || device.activeProfile !== profile || !device.connected) return;

              if (id === 0) {
                area0Base.value = { ...baseRec };
                area0Palette.value = palRec.map((e) => ({ ...e }));
                area0Matrix.value = matRec.map((e) => ({ ...e }));
                area0Available.value = true;
              } else {
                area1Base.value = { ...baseRec };
                area1Palette.value = palRec.map((e) => ({ ...e }));
                area1Matrix.value = matRec.map((e) => ({ ...e }));
                area1Available.value = true;
              }
              freshBase.set(id, { ...baseRec });
              if (mark && baseRec.openMode !== 0) useMkbwStore().noteOpenMode(mark, id, baseRec.openMode);
              if (palRec.length === PALETTE_SIZE) freshPalette.set(id, palRec.map((e) => ({ ...e })));
              const expectedLeds = t.ledCount(id);
              if (expectedLeds > 0 && matRec.length === expectedLeds) {
                freshMatrix.set(id, matRec.map((e) => ({ ...e })));
              }
            };

            await readArea(0);
            await readArea(1);
            return;
          }

          try {
            const areas = await t.getLightingAreas();
            if (gen !== device.connection || eg !== epochGen) return;
            if (device.activeProfile !== profile) return;
            areasInfo.value = areas;
            if (areas.areas[0]?.modes) area0ModeCount.value = areas.areas[0].modes;
            if (areas.areas[1]?.modes) area1ModeCount.value = areas.areas[1].modes;
          } catch {
            // Use defaults if getLightingAreas unsupported
          }

          const [b0, p0, m0, b1, p1, m1] = await Promise.all([
            t.getLightingBase(0),
            t.getPalette(0),
            t.readLedMatrix(0),
            t.getLightingBase(1),
            t.getPalette(1),
            t.readLedMatrix(1),
          ]);
          if (gen !== device.connection || eg !== epochGen) return;
          // A read carries no profile number: it reads the keyboard's active profile. Switched mid-read: drop it all.
          if (device.activeProfile !== profile) return;

          area0Base.value = { ...b0 };
          area0Palette.value = p0.map((e) => ({ ...e }));
          area0Matrix.value = m0.map((e) => ({ ...e }));
          area0Available.value = true;
          area0Unsupported.value = false;
          freshBase.set(0, { ...b0 });
          freshPalette.set(0, p0.map((e) => ({ ...e })));
          freshMatrix.set(0, m0.map((e) => ({ ...e })));

          area1Base.value = { ...b1 };
          area1Palette.value = p1.map((e) => ({ ...e }));
          area1Matrix.value = m1.map((e) => ({ ...e }));
          area1Available.value = true;
          area1Unsupported.value = false;
          freshBase.set(1, { ...b1 });
          freshPalette.set(1, p1.map((e) => ({ ...e })));
          freshMatrix.set(1, m1.map((e) => ({ ...e })));
        });
        if (gen !== device.connection || eg !== epochGen) return;
        // Not an error: nothing of the other profile was kept, and the new profile's load() reads it fresh.
        if (device.activeProfile !== profile) return;
        loadedProfile.value = profile;
      } catch (err) {
        if (gen !== device.connection || eg !== epochGen) return;
        loadError.value = err instanceof Error ? err.message : String(err);
      } finally {
        if (loadPromise === mine) {
          loading.value = false;
          loadPromise = null;
        }
      }
    })();
    loadPromise = mine;
    return mine;
  }

  // ------------------------------------------------------------------ Generic W5 & area guards
  /** Last non-zero openMode reported on this connection for `area` (AE64 defaults on AE64; W5 on generic). */
  function knownOpenMode(area: number): number | null {
    if (device.support !== 'generic') return area === 0 ? 3 : 1;
    return useMkbwStore().knownOpenMode(area);
  }

  /** True when the area's on-switch can turn lighting on (W5: generic needs a reported non-zero openMode). */
  function canTurnOn(area: number): boolean {
    return device.support !== 'generic' || knownOpenMode(area) !== null;
  }

  /** W5 refusal reason when a generic area has never reported a non-zero openMode on this connection, else null. */
  function openModeReason(area: number): string | null {
    return device.support === 'generic' && knownOpenMode(area) === null
      ? tr('mkbw.w5.unknownOpenMode')
      : null;
  }

  function canEditLightArea(area: number): area is 0 | 1 {
    if (area !== 0 && area !== 1) return false;
    if (areasTruncated.value) return false;
    return area === 0
      ? area0Available.value && !area0Unsupported.value
      : area1Available.value && !area1Unsupported.value;
  }

  function isArea0WritableMatrix(): boolean {
    if (!canEditLightArea(0)) return false;
    const shape = area0Shape.value;
    if (!shape || shape.rows < 2 || shape.rows > LED_MATRIX_ROWS || shape.cols < 1 || shape.cols > LED_MATRIX_COLS) {
      return false;
    }
    const n = device.transport?.ledCount(0) ?? 0;
    return n > 0 && freshMatrix.get(0)?.length === n;
  }

  // ------------------------------------------------------------------ Sync jobs
  // Not saved: the shown value is no longer what the keyboard has, so the next visit reloads it.
  /** Bumped when a dropped job left the shown values stale: an open Lighting page reloads them. */
  const staleSeq = ref(0);
  const markStale = () => { loadedProfile.value = null; staleSeq.value++; };

  // DESIGN v6.47b–c (P3A-1, P3A-4; kills MW3A-22, MW3A-25): after any generic restore leaves its slot, advance
  // load generation, drop any in-flight load, forget cached board snapshots, and mark stale (never instantiates mkbw on AE64).
  watch(
    () => (device.support === 'generic' ? useMkbwStore().restoreEpoch : 0),
    (n, o) => {
      if (n === o || device.support !== 'generic') return;
      epochGen++;
      freshBase.clear();
      freshPalette.clear();
      freshMatrix.clear();
      loadPromise = null;
      loading.value = false;
      markStale();
    },
    { flush: 'sync' },
  );

  const areaMsg = (area: number): MessageDesc => msg(
    area === 0 ? 'lighting.tabKeys' : device.support === 'generic' ? 'lighting.tabStripGeneric' : 'lighting.tabStrip',
  );

  function baseJob(area: number, profile: number, base: LightingBase): SyncJob {
    const labelMsg = msg('lighting.syncBase', { area: areaMsg(area) });
    if (device.support !== 'generic') {
      const written = { ...base };
      return {
        key: `light:base:${profile}:${area}`,
        group: SAVE_GROUP.LIGHTING,
        profile,
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        onDrop: markStale,
        write: async (t: Ae64Transport) => {
          await t.setLightingBase(written);
        },
        verify: async (t: Ae64Transport) => {
          const read = await t.getLightingBase(area);
          freshBase.set(area, { ...read });
          const expOpenMode = written.open ? (written.openMode || 1) : 0;
          return read.openMode === expOpenMode &&
            read.mode === written.mode &&
            read.brightness === written.brightness &&
            read.speed === written.speed &&
            read.direction === written.direction &&
            read.paletteIndex === written.paletteIndex;
        },
      };
    }
    const written: LightingBase = { ...base, area, open: base.openMode !== 0 };
    return {
      key: `light:base:${profile}:${area}`,
      group: SAVE_GROUP.LIGHTING,
      profile,
      kind: 'lightBase',
      atOnce: false,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: () => {
        const prev = freshBase.get(area);
        return prev ? [{ target: `lightBase:${area}`, before: { ...prev } }] : [];
      },
      onDrop: () => {
        if (loadedProfile.value !== profile) return;
        const real = freshBase.get(area);
        if (real) {
          if (area === 0) area0Base.value = { ...real };
          else area1Base.value = { ...real };
        } else {
          markStale();
        }
      },
      write: async (t: Ae64Transport) => {
        await t.setLightingBase(written);
      },
      verify: async (t: Ae64Transport) => {
        const conn = device.connection;
        const eg = epochGen;
        const mark = useMkbwStore().readMark();
        const read = await t.getLightingBase(area);
        if (conn === device.connection && eg === epochGen) freshBase.set(area, { ...read });
        if (read.openMode !== 0) useMkbwStore().noteOpenMode(mark, area, read.openMode);
        return lightBaseEqual(read, written);
      },
    };
  }

  function paletteJob(area: number, profile: number, palette: PaletteEntry[]): SyncJob {
    const written = palette.map((e) => ({ ...e }));
    const labelMsg = msg('lighting.syncPalette', { area: areaMsg(area) });
    if (device.support !== 'generic') {
      return {
        key: `light:palette:${profile}:${area}`,
        group: SAVE_GROUP.LIGHTING,
        profile,
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        onDrop: markStale,
        write: async (t: Ae64Transport) => {
          await t.setPalette(area, written);
        },
        verify: async (t: Ae64Transport) => {
          const read = await t.getPalette(area);
          freshPalette.set(area, read.map((e) => ({ ...e })));
          return written.every((w, i) =>
            read[i] && read[i].r === w.r && read[i].g === w.g && read[i].b === w.b,
          );
        },
      };
    }
    return {
      key: `light:palette:${profile}:${area}`,
      group: SAVE_GROUP.LIGHTING,
      profile,
      kind: 'palette',
      atOnce: false,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: () => {
        const prev = freshPalette.get(area);
        return prev && prev.length === PALETTE_SIZE
          ? [{ target: `palette:${area}`, before: prev.map((e) => ({ ...e })) }]
          : [];
      },
      onDrop: () => {
        if (loadedProfile.value !== profile) return;
        const real = freshPalette.get(area);
        if (real && real.length === PALETTE_SIZE) {
          if (area === 0) area0Palette.value = real.map((e) => ({ ...e }));
          else area1Palette.value = real.map((e) => ({ ...e }));
        } else {
          markStale();
        }
      },
      write: async (t: Ae64Transport) => {
        const latest = freshPalette.get(area);
        const payload = written.map((w, i) => ({
          r: w.r,
          g: w.g,
          b: w.b,
          hue: latest?.[i]?.hue ?? w.hue,
        }));
        await t.setPalette(area, payload);
      },
      verify: async (t: Ae64Transport) => {
        const read = await t.getPalette(area);
        if (read.length === PALETTE_SIZE) {
          freshPalette.set(area, read.map((e) => ({ ...e })));
          if (loadedProfile.value === profile) {
            const targetRef = area === 0 ? area0Palette : area1Palette;
            if (targetRef.value.length === PALETTE_SIZE) {
              targetRef.value = targetRef.value.map((e, i) => ({ ...e, hue: read[i].hue }));
            }
          }
        }
        return read.length === PALETTE_SIZE && paletteEqual(read, written);
      },
    };
  }

  function matrixJob(area: number, profile: number, matrix: LedRecord[]): SyncJob {
    const written = matrix.map((e) => ({ ...e }));
    const labelMsg = msg('lighting.syncMatrix', { area: areaMsg(area) });
    if (device.support !== 'generic') {
      return {
        key: `light:matrix:${profile}:${area}`,
        group: SAVE_GROUP.LIGHTING,
        profile,
        settle: true,
        labelMsg,
        get label() { return formatMessage(labelMsg); },
        onDrop: markStale,
        write: async (t: Ae64Transport) => {
          await t.writeLedMatrix(area, written);
        },
        verify: async (t: Ae64Transport) => {
          const read = await t.readLedMatrix(area);
          freshMatrix.set(area, read.map((e) => ({ ...e })));
          return written.every((w, i) => {
            const r = read[i];
            if (!r) return false;
            if (w.custom) {
              return r.custom && r.r === w.r && r.g === w.g && r.b === w.b;
            }
            return !r.custom;
          });
        },
      };
    }
    return {
      key: `light:matrix:${profile}:${area}`,
      group: SAVE_GROUP.LIGHTING,
      profile,
      kind: 'ledPage',
      atOnce: false,
      settle: true,
      labelMsg,
      get label() { return formatMessage(labelMsg); },
      targets: () => {
        const prev = freshMatrix.get(area);
        const n = device.transport?.ledCount(area) ?? 0;
        if (!prev || n <= 0 || prev.length !== n) return [];
        const out: GenericJobTarget[] = [];
        for (let p = 0; p * LED_RECORDS_PER_PACKET < n; p++) {
          const start = p * LED_RECORDS_PER_PACKET;
          const end = Math.min(n, start + LED_RECORDS_PER_PACKET);
          out.push({
            target: `ledPage:${area},${p}`,
            before: prev.slice(start, end).map((e) => ({ ...e })),
          });
        }
        return out;
      },
      onDrop: () => {
        if (loadedProfile.value !== profile) return;
        const real = freshMatrix.get(area);
        if (real && real.length > 0) {
          if (area === 0) area0Matrix.value = real.map((e) => ({ ...e }));
          else area1Matrix.value = real.map((e) => ({ ...e }));
        } else {
          markStale();
        }
      },
      write: async (t: Ae64Transport) => {
        const n = t.ledCount(area);
        await t.writeLedMatrix(area, written.slice(0, n));
      },
      verify: async (t: Ae64Transport) => {
        const read = await t.readLedMatrix(area);
        const n = t.ledCount(area);
        if (read.length > 0 && read.length === n) {
          freshMatrix.set(area, read.map((e) => ({ ...e })));
        }
        return n > 0 && read.length === n && written.length === n && ledPageEqual(read, written);
      },
    };
  }

  // ------------------------------------------------------------------ Edits & History
  function applyBase(area: number, patch: Partial<LightingBase>, label: string | StoredMessage, coalesce?: string): void {
    const profile = device.activeProfile;
    if (loadedProfile.value !== profile) return;
    const isGeneric = device.support === 'generic';
    if (isGeneric && (!canEditLightArea(area) || !freshBase.has(area))) return;
    const target = area === 0 ? area0Base : area1Base;
    const before = { ...target.value };
    const modeCount = area === 0 ? area0ModeCount.value : area1ModeCount.value;
    const maxMode = modeCount - 1;

    const next: LightingBase = { ...before, ...patch };
    if (next.brightness !== undefined) next.brightness = Math.max(0, Math.min(100, Math.round(next.brightness)));
    if (next.speed !== undefined) next.speed = Math.max(0, Math.min(100, Math.round(next.speed)));
    if (next.direction !== undefined) next.direction = next.direction ? 1 : 0;
    if (next.paletteIndex !== undefined) next.paletteIndex = Math.max(0, Math.min(PALETTE_SIZE - 1, Math.round(next.paletteIndex)));

    if (isGeneric) {
      next.area = area;
      if (patch.mode !== undefined) {
        const roundedMode = Math.round(patch.mode);
        if (modeCount <= 0) {
          if (roundedMode !== before.mode) return;
          next.mode = before.mode;
        } else {
          next.mode = Math.max(0, Math.min(maxMode, roundedMode));
        }
      } else {
        next.mode = before.mode;
      }

      const known = knownOpenMode(area);
      const freshOpen = freshBase.get(area)?.openMode ?? 0;
      const isAllowedOpenMode = (v: number): boolean =>
        v === 0 || (known !== null && v === known) || (freshOpen !== 0 && v === freshOpen);

      if (patch.openMode !== undefined) {
        if (!Number.isInteger(patch.openMode) || !isAllowedOpenMode(patch.openMode)) return;
        next.openMode = patch.openMode;
        next.open = patch.openMode !== 0;
      } else if (patch.open !== undefined) {
        if (!patch.open) {
          next.open = false;
          next.openMode = 0;
        } else if (next.openMode === 0) {
          const turnOnMode = known ?? (freshOpen !== 0 ? freshOpen : null);
          if (turnOnMode === null) return;
          next.openMode = turnOnMode;
          next.open = true;
        } else if (!isAllowedOpenMode(next.openMode)) {
          return;
        }
      } else if (!isAllowedOpenMode(next.openMode)) {
        return;
      }
    } else {
      if (next.mode !== undefined) next.mode = Math.max(0, Math.min(Math.max(maxMode, 0), Math.round(next.mode)));

      if (patch.openMode !== undefined) {
        next.openMode = patch.openMode;
        next.open = patch.openMode !== 0;
      } else if (patch.open !== undefined) {
        next.open = patch.open;
        if (!patch.open) {
          next.openMode = 0;
        } else if (next.openMode === 0) {
          next.openMode = area === 0 ? 3 : 1;
        }
      }
    }

    const same = before.open === next.open &&
      before.openMode === next.openMode &&
      before.mode === next.mode &&
      before.brightness === next.brightness &&
      before.speed === next.speed &&
      before.direction === next.direction &&
      before.paletteIndex === next.paletteIndex;
    if (same) return;

    const commit = (val: LightingBase) => {
      if (device.activeProfile !== profile) return;
      if (isGeneric) {
        const curKnown = knownOpenMode(area);
        const curFreshOpen = freshBase.get(area)?.openMode ?? 0;
        const openOk = val.openMode === 0
          || (curKnown !== null && val.openMode === curKnown)
          || (curFreshOpen !== 0 && val.openMode === curFreshOpen);
        if (!canEditLightArea(area) || !freshBase.has(area) || !openOk) return;
      }
      target.value = { ...val };
      sync.enqueue(baseJob(area, profile, val));
    };

    commit(next);
    history.push({
      labelMsg: toStoredMessage(label),
      undo: () => commit(before),
      redo: () => commit(next),
      coalesce: coalesce ? `light:base:${area}:${coalesce}` : undefined,
    });
  }

  function applyPaletteColor(
    area: number,
    index: number,
    color: { r: number; g: number; b: number },
    label: string | StoredMessage,
    coalesce?: string,
  ): void {
    const profile = device.activeProfile;
    if (loadedProfile.value !== profile || index < 1 || index >= PALETTE_SIZE) return;
    const isGeneric = device.support === 'generic';
    if (isGeneric && (!canEditLightArea(area) || freshPalette.get(area)?.length !== PALETTE_SIZE)) return;
    const target = area === 0 ? area0Palette : area1Palette;
    const current = target.value;
    if (!current[index]) return;
    if (isGeneric && current.length !== PALETTE_SIZE) return;

    const before = current.map((e) => ({ ...e }));
    const after = current.map((e, i) =>
      i === index
        ? { ...e, r: Math.max(0, Math.min(255, Math.round(color.r))), g: Math.max(0, Math.min(255, Math.round(color.g))), b: Math.max(0, Math.min(255, Math.round(color.b))) }
        : { ...e },
    );

    const same = current[index].r === after[index].r &&
      current[index].g === after[index].g &&
      current[index].b === after[index].b;
    if (same) return;

    const commit = (val: PaletteEntry[]) => {
      if (device.activeProfile !== profile) return;
      if (isGeneric && (!canEditLightArea(area) || freshPalette.get(area)?.length !== PALETTE_SIZE)) return;
      target.value = val.map((e) => ({ ...e }));
      sync.enqueue(paletteJob(area, profile, val));
    };

    commit(after);
    history.push({
      labelMsg: toStoredMessage(label),
      undo: () => commit(before),
      redo: () => commit(after),
      coalesce: coalesce ? `light:pal:${area}:${index}:${coalesce}` : undefined,
    });
  }

  function applyKeyColors(keyIds: number[], color: { r: number; g: number; b: number }, label: string | StoredMessage): void {
    const profile = device.activeProfile;
    if (loadedProfile.value !== profile || !keyIds.length) return;
    const isGeneric = device.support === 'generic';
    if (isGeneric && (!isArea0WritableMatrix() || area0Matrix.value.length !== (device.transport?.ledCount(0) ?? 0))) return;
    const before = area0Matrix.value.map((e) => ({ ...e }));
    const after = area0Matrix.value.map((e) => ({ ...e }));

    const targetIndices = new Set<number>();
    for (const id of keyIds) {
      const k = keyById(id);
      if (!k) continue;
      for (const idx of keyMatrixIndices(k, isGeneric)) targetIndices.add(idx);
    }

    const r = Math.max(0, Math.min(255, Math.round(color.r)));
    const g = Math.max(0, Math.min(255, Math.round(color.g)));
    const b = Math.max(0, Math.min(255, Math.round(color.b)));

    let changed = false;
    for (const idx of targetIndices) {
      if (idx >= after.length) continue;
      const cur = after[idx];
      if (!cur.custom || cur.r !== r || cur.g !== g || cur.b !== b) {
        after[idx] = { r, g, b, custom: true };
        changed = true;
      }
    }
    if (!changed) return;

    const commit = (val: LedRecord[]) => {
      if (device.activeProfile !== profile) return;
      if (isGeneric && (!isArea0WritableMatrix() || val.length !== (device.transport?.ledCount(0) ?? 0))) return;
      area0Matrix.value = val.map((e) => ({ ...e }));
      sync.enqueue(matrixJob(0, profile, val));
    };

    commit(after);
    history.push({
      labelMsg: toStoredMessage(label),
      undo: () => commit(before),
      redo: () => commit(after),
    });
  }

  function clearKeyColors(keyIds: number[], label: string | StoredMessage): void {
    const profile = device.activeProfile;
    if (loadedProfile.value !== profile || !keyIds.length) return;
    const isGeneric = device.support === 'generic';
    if (isGeneric && (!isArea0WritableMatrix() || area0Matrix.value.length !== (device.transport?.ledCount(0) ?? 0))) return;
    const before = area0Matrix.value.map((e) => ({ ...e }));
    const after = area0Matrix.value.map((e) => ({ ...e }));

    const targetIndices = new Set<number>();
    for (const id of keyIds) {
      const k = keyById(id);
      if (!k) continue;
      for (const idx of keyMatrixIndices(k, isGeneric)) targetIndices.add(idx);
    }

    let changed = false;
    for (const idx of targetIndices) {
      if (idx >= after.length) continue;
      if (after[idx].custom) {
        after[idx] = { ...after[idx], custom: false };
        changed = true;
      }
    }
    if (!changed) return;

    const commit = (val: LedRecord[]) => {
      if (device.activeProfile !== profile) return;
      if (isGeneric && (!isArea0WritableMatrix() || val.length !== (device.transport?.ledCount(0) ?? 0))) return;
      area0Matrix.value = val.map((e) => ({ ...e }));
      sync.enqueue(matrixJob(0, profile, val));
    };

    commit(after);
    history.push({
      labelMsg: toStoredMessage(label),
      undo: () => commit(before),
      redo: () => commit(after),
    });
  }

  function clearAllKeyColors(label: string | StoredMessage): void {
    clearKeyColors(device.keys.map((k) => k.id), label);
  }

  function applyStripColors(ledIndices: number[], color: { r: number; g: number; b: number }, label: string | StoredMessage): void {
    if (device.support === 'generic') return;
    const profile = device.activeProfile;
    if (loadedProfile.value !== profile || !ledIndices.length) return;
    const before = area1Matrix.value.map((e) => ({ ...e }));
    const after = area1Matrix.value.map((e) => ({ ...e }));

    const r = Math.max(0, Math.min(255, Math.round(color.r)));
    const g = Math.max(0, Math.min(255, Math.round(color.g)));
    const b = Math.max(0, Math.min(255, Math.round(color.b)));

    let changed = false;
    for (const idx of ledIndices) {
      if (idx < 0 || idx >= LED_STRIP_COUNT || idx >= after.length) continue;
      const cur = after[idx];
      if (!cur.custom || cur.r !== r || cur.g !== g || cur.b !== b) {
        after[idx] = { r, g, b, custom: true };
        changed = true;
      }
    }
    if (!changed) return;

    const commit = (val: LedRecord[]) => {
      if (device.activeProfile !== profile) return;
      area1Matrix.value = val.map((e) => ({ ...e }));
      sync.enqueue(matrixJob(1, profile, val));
    };

    commit(after);
    history.push({
      labelMsg: toStoredMessage(label),
      undo: () => commit(before),
      redo: () => commit(after),
    });
  }

  function clearStripColors(ledIndices: number[], label: string | StoredMessage): void {
    if (device.support === 'generic') return;
    const profile = device.activeProfile;
    if (loadedProfile.value !== profile || !ledIndices.length) return;
    const before = area1Matrix.value.map((e) => ({ ...e }));
    const after = area1Matrix.value.map((e) => ({ ...e }));

    let changed = false;
    for (const idx of ledIndices) {
      if (idx < 0 || idx >= LED_STRIP_COUNT || idx >= after.length) continue;
      if (after[idx].custom) {
        after[idx] = { ...after[idx], custom: false };
        changed = true;
      }
    }
    if (!changed) return;

    const commit = (val: LedRecord[]) => {
      if (device.activeProfile !== profile) return;
      area1Matrix.value = val.map((e) => ({ ...e }));
      sync.enqueue(matrixJob(1, profile, val));
    };

    commit(after);
    history.push({
      labelMsg: toStoredMessage(label),
      undo: () => commit(before),
      redo: () => commit(after),
    });
  }

  function clearAllStripColors(label: string | StoredMessage): void {
    if (device.support === 'generic') return;
    const all = Array.from({ length: LED_STRIP_COUNT }, (_, i) => i);
    clearStripColors(all, label);
  }

  // ------------------------------------------------------------------ Live preview (up to ~70 frames a second)
  // LED60: the next frame is read once the one before it is done, at most ~70 a second (a frame starts >= 14 ms after the
  // one before) and never more than one per display frame. Faster gave nothing to see and cost the page its frame budget:
  // painting a frame restyles every keycap, and at the bus's ~85 Hz on a 100 Hz screen the main thread spent ~410 ms a
  // second (measured on LED60, headless Chromium, demo Max). Each frame reads only the area-0 packets that hold a key's
  // LED (Max: 7 of 9) and the 3 strip packets, one `05 03` request at a time through the transport's FIFO queue, so a
  // write waits for one packet at most. Nothing is read while the tab is hidden, the device is busy, a write is waiting
  // or running, or live preview is off; after a failed read the next try waits 500 ms.
  const FRAME_MS = 14;
  const HIDDEN_POLL_MS = 500;
  const ERROR_RETRY_MS = 500;
  const PAUSED_POLL_MS = 50;
  const STRIP_PAGES = Array.from({ length: Math.ceil(LED_STRIP_COUNT / LED_RECORDS_PER_PACKET) }, (_, p) => p);
  /** The area-0 packets with a key's LED, from the keys of the connected model (cell row * 21 + col, 15 per packet). */
  const livePages = computed(() => [...new Set(device.keys.map((k) => Math.floor((k.row * LED_MATRIX_COLS + k.col) / LED_RECORDS_PER_PACKET)))]
    .sort((a, b) => a - b));
  const scratchKeys = new Uint8Array(LED_MATRIX_TOTAL * 3);
  const scratchStrip = new Uint8Array(LED_STRIP_COUNT * 3);

  const hasRaf = typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function';
  const raf = (cb: () => void): unknown => (hasRaf ? requestAnimationFrame(cb) : setTimeout(cb, 16));
  const cancelRaf = (id: unknown) => (hasRaf ? cancelAnimationFrame(id as number) : clearTimeout(id as ReturnType<typeof setTimeout>));
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let rafId: unknown = null;
  /** display frames seen while reading (the frame clock) */
  let rafCount = 0;
  /** the frame just read started within the current display frame: the next one starts on the next display frame */
  let waitingForRaf = false;
  let reading = false;
  /** performance.now() before which the next frame does not start */
  let nextFrameAt = 0;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const tabHidden = () => typeof document !== 'undefined' && document.hidden;
  function canRead(): boolean {
    return polling.value && device.support !== 'generic' && !tabHidden() && device.connected && livePreview.value && !device.exclusiveActive &&
      sync.state !== 'writing' && sync.state !== 'pending';
  }

  function onRaf(): void {
    rafId = null;
    rafCount++;
    if (!polling.value) return;
    if (waitingForRaf) {
      waitingForRaf = false;
      tickLivePreview();
    } else if (reading) {
      rafId = raf(onRaf);
    }
  }
  function ensureRaf(): void {
    if (rafId === null) rafId = raf(onRaf);
  }
  function later(ms: number): void {
    pollTimer = setTimeout(() => { pollTimer = null; tickLivePreview(); }, ms);
  }

  function tickLivePreview(): void {
    if (!polling.value || reading || pollTimer || waitingForRaf) return;
    if (tabHidden()) return later(HIDDEN_POLL_MS); // nobody sees the frames and they keep the HID bus busy
    if (!canRead()) return later(PAUSED_POLL_MS);
    const wait = nextFrameAt - now();
    if (wait > 0) return later(Math.ceil(wait));
    void readLiveFrame();
  }

  function copyRecords(dst: Uint8Array, recs: LedRecord[], page: number, count: number): void {
    for (let i = page * LED_RECORDS_PER_PACKET; i < Math.min(count, (page + 1) * LED_RECORDS_PER_PACKET); i++) {
      const r = recs[i];
      if (!r) continue;
      dst[i * 3] = r.r;
      dst[i * 3 + 1] = r.g;
      dst[i * 3 + 2] = r.b;
    }
  }

  async function readLiveFrame(): Promise<void> {
    reading = true;
    const startedAt = rafCount;
    ensureRaf();
    let whole = false;
    let failed = false;
    try {
      // One request per packet, checked in between: a write that became pending stops the frame at the packet in flight.
      // Anchor nextFrameAt once the first packet is answered on the bus, so a queued request ahead of this frame cannot
      // shorten the bus gap to the next frame below FRAME_MS.
      whole = await device.withTransport(async (t) => {
        let first = true;
        const readPage = async (area: number, p: number) => {
          const recs = await t.readLedMatrix(area, [p]);
          if (first) {
            first = false;
            nextFrameAt = now() + FRAME_MS;
          }
          return recs;
        };
        for (const p of livePages.value) {
          if (!canRead()) return false;
          copyRecords(scratchKeys, await readPage(0, p), p, LED_MATRIX_TOTAL);
        }
        for (const p of STRIP_PAGES) {
          if (!canRead()) return false;
          copyRecords(scratchStrip, await readPage(1, p), p, LED_STRIP_COUNT);
        }
        return true;
      }, { exclusive: false });
    } catch {
      failed = true;
    } finally {
      reading = false;
    }
    if (!polling.value) return;
    if (failed) {
      liveError.value = true;
      liveHasFrame.value = false;
      return later(ERROR_RETRY_MS);
    }
    if (!whole) return tickLivePreview(); // stopped half way: wait as the reason says
    liveFrame.keys.set(scratchKeys);
    liveFrame.strip.set(scratchStrip);
    liveFrame.seq++;
    if (liveError.value) liveError.value = false;
    if (!liveHasFrame.value) liveHasFrame.value = true;
    if (rafCount > startedAt) {
      // a display frame has passed since this one started: the next starts on its own task, 14 ms after this one did
      later(Math.max(0, Math.ceil(nextFrameAt - now())));
    } else {
      waitingForRaf = true;
      ensureRaf();
    }
  }

  function startLivePolling() {
    if (device.support === 'generic') return; // live preview is AE64 only (DESIGN MKB §10.2)
    if (polling.value) return;
    polling.value = true;
    tickLivePreview();
  }

  function stopLivePolling() {
    polling.value = false;
    liveHasFrame.value = false;
    waitingForRaf = false;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (rafId !== null) {
      cancelRaf(rafId);
      rafId = null;
    }
  }

  return {
    loading,
    loadError,
    loadedProfile,
    staleSeq,

    area0Base,
    area0Palette,
    area0Matrix,
    area0ModeCount,

    area1Base,
    area1Palette,
    area1Matrix,
    area1ModeCount,

    areasInfo,
    area0Available,
    area0Unsupported,
    area1Available,
    area1Unsupported,
    area0Shape,
    area1Shape,
    extraAreas,
    areasTruncated,

    keyCustomColors,
    stripCustomColors,

    livePreview,
    liveFrame,
    liveHasFrame,
    livePages,
    polling,
    liveError,

    load,
    knownOpenMode,
    canTurnOn,
    openModeReason,
    applyBase,
    applyPaletteColor,
    applyKeyColors,
    clearKeyColors,
    clearAllKeyColors,
    applyStripColors,
    clearStripColors,
    clearAllStripColors,

    startLivePolling,
    stopLivePolling,
  };
});
