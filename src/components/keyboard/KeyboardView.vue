<script setup lang="ts">
// Scalable keyboard on a case panel. Selection is wired to the selection store:
// click = replace, Ctrl/⌘-click = toggle, Shift-click = range, drag = box select (Ctrl/Shift adds),
// click on the case clears, Esc clears. Arrow keys move focus between keys, Space/Enter selects.
import { computed, h, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import type { Component, FunctionalComponent } from 'vue';
import Keycap from './Keycap.vue';
import type { SubLine } from './Keycap.vue';
import type { LedGlow } from '../../ledGlow';
import { layoutBounds } from '../../protocol';
import type { PhysicalKey } from '../../protocol';
import { useDeviceStore } from '../../stores/device';
import { useFlashStore } from '../../stores/flash';
import { useSelectionStore } from '../../stores/selection';
import type { SelectMode } from '../../stores/selection';
import { t } from '../../i18n/vi';

const props = defineProps<{
  keys: PhysicalKey[];
  legend?: (key: PhysicalKey) => string;
  sublabel?: (key: PhysicalKey) => string | SubLine[] | undefined;
  /** Accessible sublabel inserted after the legend whether a visual sublabel shows or not (replaces sublabel text when set). */
  sublabelAria?: (key: PhysicalKey) => string | undefined;
  /** Small accent value on the keycap's bottom-left. */
  badge?: (key: PhysicalKey) => string | undefined;
  /** Accessible name / tooltip for a key's badge (replaces the badge text in the key's aria-label). */
  badgeTitle?: (key: PhysicalKey) => string | undefined;
  /** Tabler icon shown as the badge instead of its text. */
  badgeIcon?: (key: PhysicalKey) => Component | undefined;
  /** Extra class on a key's badge (e.g. 'cap__badge--shallow' for calibration's "too shallow"). */
  badgeClass?: (key: PhysicalKey) => string | undefined;
  fill?: (key: PhysicalKey) => number | undefined;
  /** A 1.5px line across the key face at this depth (0..1), e.g. the deepest reading; undefined = none. */
  mark?: (key: PhysicalKey) => number | undefined;
  color?: (key: PhysicalKey) => string | undefined;
  /** LED bar height in px for every key (Keycap default 2). */
  ledHeight?: number;
  /** 'glow' lights the whole key from `glow` instead of drawing the `color` bar (Lighting; the live page's results).
   *  A function picks it per key (the live page keeps the followed key's bar on keys without a result). */
  ledStyle?: 'bar' | 'glow' | ((key: PhysicalKey) => 'bar' | 'glow' | undefined);
  /** Glow style: a key's lit LED (`led` is any CSS colour at full brightness, `level` 0..1); undefined = off. */
  glow?: (key: PhysicalKey) => LedGlow | undefined;
  /** Status text appended to a key's accessible name (e.g. when the state is shown only by colour). */
  status?: (key: PhysicalKey) => string | undefined;
  /** CSS colour (e.g. 'var(--k-dks)') for a key's values; sets --metric on the keycap. */
  tone?: (key: PhysicalKey) => string | undefined;
  /** Marks a key with a dashed warn outline; its label is appended to the accessible name and the title. */
  flag?: (key: PhysicalKey) => { label: string } | undefined;
  state?: (key: PhysicalKey) => 'pressed' | undefined;
  /** Draws a key as selected (accent ring) on a board that does not select (calibration marks a key from its chip); no
   *  aria-pressed and no selection store. */
  marked?: (key: PhysicalKey) => boolean;
  /** id of the sentence that explains the values on the keys (aria-describedby of the board). */
  describedby?: string;
  selectable?: boolean;
  /** A board that does not select (no `selectable`) but opens a key: a click, Enter or Space on a key calls it (the
   *  Overview page opens the key in the Travel tab). Ignored on a selectable board. */
  pick?: (key: PhysicalKey) => void;
  /** Shows skeleton value lines while page data loads. */
  loading?: boolean;
  /** Key ids showing the top-right changed dot (e.g. Keymap keys differing from default). */
  changed?: ReadonlySet<number>;
}>();
/** U-04: a key the user picked on a selectable board: exactly one key added to the selection by a click / tap on it, or
 *  Enter / Space on it (not a box, a range, the selection bar or a toggle-off). Pages that wait for "a key" listen here
 *  instead of guessing from the selection's size. */
const emit = defineEmits<{ picked: [id: number] }>();

const MAX_UNIT = 72;
const MIN_UNIT = 24;
const DRAG_THRESHOLD = 5;

const sel = useSelectionStore();
const device = useDeviceStore();
const flashStore = useFlashStore();
const isGeneric = computed(() => device.support === 'generic');
const root = ref<HTMLElement | null>(null);
const scroller = ref<HTMLElement | null>(null);
const plate = ref<HTMLElement | null>(null);
const width = ref(0);
const overflowing = ref(false);
const bounds = computed(() => layoutBounds(props.keys));
const unit = computed(() => {
  if (!bounds.value.width) return MAX_UNIT;
  return Math.max(MIN_UNIT, Math.min(MAX_UNIT, width.value / bounds.value.width));
});
const box = ref<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
const focusId = ref<number | null>(null);

/** Wraps the plate in a horizontal scroll container on generic boards only, leaving AE64's DOM unchanged (DESIGN MKB §8.8 KB1). */
const PlateWrap: FunctionalComponent<{ wrap: boolean }> = (p, { slots }) => {
  const child = slots.default?.()[0];
  return p.wrap
    ? h('div', { class: 'kb__scroll', ref: (el) => { scroller.value = el as HTMLElement | null; } }, child)
    : child;
};
PlateWrap.props = ['wrap'];

function updateOverflow() {
  const el = scroller.value;
  if (!isGeneric.value || !el) {
    overflowing.value = false;
    return;
  }
  overflowing.value = el.clientWidth > 0
    ? el.scrollWidth > el.clientWidth
    : width.value > 0 && bounds.value.width * unit.value > width.value;
}
watch([isGeneric, unit, bounds, scroller], updateOverflow, { flush: 'post' });

/** Combines caller's flag (e.g. uncalibrated) with generic unknown-width ratio note (DESIGN MKB §8.3). */
function keyFlag(k: PhysicalKey): { label: string } | undefined {
  const base = props.flag?.(k);
  const unknown = k.unknownRatio !== undefined ? t('mkb.layout.unknownSize', { code: k.unknownRatio }) : null;
  if (base && unknown) return { label: `${base.label} · ${unknown}` };
  if (unknown) return { label: unknown };
  return base;
}

let ro: ResizeObserver | null = null;
let start: { x: number; y: number; id: number | null; mods: SelectMode } | null = null;

function modeOf(e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): SelectMode {
  return e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : 'replace';
}

/** Pointer position in plate coordinates (the plate is centred in the case, so measure it, not the case). */
function local(e: PointerEvent) {
  const r = plate.value!.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/** Lost capture / cancel / window blur: end the box-select instead of leaving the box following the mouse. */
function cancelDrag() {
  box.value = null;
  start = null;
}

function onPointerDown(e: PointerEvent) {
  if (!props.selectable || e.button !== 0) return;
  // Let native mouse drags on the generic scroller's horizontal scrollbar work without starting a box select.
  if (scroller.value && e.target === scroller.value && scroller.value.clientHeight > 0) {
    if (e.clientY > scroller.value.getBoundingClientRect().top + scroller.value.clientHeight) return;
  }
  const keyEl = (e.target as HTMLElement).closest<HTMLElement>('[data-key]');
  const p = local(e);
  start = { ...p, id: keyEl ? Number(keyEl.dataset.key) : null, mods: modeOf(e) };
  root.value!.setPointerCapture(e.pointerId);
}

/** Keys whose cap intersects the drag box (plate coordinates). */
function keysInBox(b: { x0: number; y0: number; x1: number; y1: number }): number[] {
  const [x0, x1] = [Math.min(b.x0, b.x1), Math.max(b.x0, b.x1)];
  const [y0, y1] = [Math.min(b.y0, b.y1), Math.max(b.y0, b.y1)];
  const u = unit.value;
  return props.keys.filter((k) => k.x * u < x1 && (k.x + k.w) * u > x0 && k.y * u < y1 && (k.y + 1) * u > y0).map((k) => k.id);
}

/** Live preview while box-selecting: the keys the box covers light up as it grows (added to the selection with Ctrl/Shift). */
const boxHits = computed<Set<number> | null>(() => (box.value ? new Set(keysInBox(box.value)) : null));
const boxAdds = ref(false);
function isSelected(id: number): boolean {
  const hits = boxHits.value;
  if (!hits) return sel.selected.has(id);
  return hits.has(id) || (boxAdds.value && sel.selected.has(id));
}

function onPointerMove(e: PointerEvent) {
  if (!start) return;
  const p = local(e);
  if (!box.value && Math.hypot(p.x - start.x, p.y - start.y) < DRAG_THRESHOLD) return;
  // While the generic plate overflows horizontally, touch swipes pan the scroller instead of box-selecting.
  if (overflowing.value && e.pointerType === 'touch') {
    cancelDrag();
    return;
  }
  boxAdds.value = start.mods !== 'replace';
  box.value = { x0: start.x, y0: start.y, x1: p.x, y1: p.y };
}

function onPointerUp(e: PointerEvent) {
  if (!start) return;
  const s = start;
  start = null;
  if (box.value) {
    const hit = keysInBox(box.value);
    box.value = null;
    sel.selectMany(hit, s.mods === 'replace' ? 'replace' : 'range');
    return;
  }
  if (s.id === null) {
    if (!e.ctrlKey && !e.shiftKey && !e.metaKey) sel.clear();
    return;
  }
  sel.select(s.id, s.mods);
  focusId.value = s.id;
  if (s.mods !== 'range' && sel.selected.has(s.id)) emit('picked', s.id);
}

function focusKey(id: number, preventScroll = false) {
  focusId.value = id;
  root.value?.querySelector<HTMLElement>(`[data-key="${id}"]`)?.focus({ preventScroll });
}

function neighbour(from: PhysicalKey, key: string): PhysicalKey | undefined {
  const keys = props.keys;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const row = keys.filter((k) => k.uiRow === from.uiRow).sort((a, b) => a.x - b.x);
    const i = row.indexOf(from);
    return row[i + (key === 'ArrowRight' ? 1 : -1)];
  }
  const target = from.uiRow + (key === 'ArrowDown' ? 1 : -1);
  const cx = from.x + from.w / 2;
  return keys
    .filter((k) => k.uiRow === target)
    .sort((a, b) => Math.abs(a.x + a.w / 2 - cx) - Math.abs(b.x + b.w / 2 - cx))[0];
}

function onKeyDown(e: KeyboardEvent, key: PhysicalKey) {
  if (e.key.startsWith('Arrow')) {
    e.preventDefault();
    const n = neighbour(key, e.key);
    if (n) {
      focusKey(n.id);
      revealInScroller(n.id);
      if (e.shiftKey && props.selectable) sel.select(n.id, 'range');
    }
  } else if ((e.key === ' ' || e.key === 'Enter') && props.selectable) {
    e.preventDefault();
    const mode = modeOf(e);
    sel.select(key.id, mode);
    if (mode !== 'range' && sel.selected.has(key.id)) emit('picked', key.id);
  }
}

function onWindowKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !props.selectable || e.defaultPrevented) return;
  const el = e.target as HTMLElement | null;
  if (el?.closest('[role="dialog"]') || (el?.tagName === 'INPUT' && !el.closest('[data-app-keys]')) || el?.tagName === 'TEXTAREA' || el?.isContentEditable) return;
  sel.clear();
  // Esc from a clean NumberField also leaves the field: focus lands on the plate's tab stop, so the next
  // arrow moves between keys instead of editing the selection. Only a selectable board takes it.
  if (el?.closest('[data-app-keys]') && tabStop.value !== undefined) {
    focusKey(tabStop.value, true);
    revealBoard(tabStop.value);
  }
}

/** On generic boards, scroll only the keyboard's horizontal scroller (never the page) so the key and its inner
 *  padding margin are fully visible. */
function revealInScroller(id: number) {
  const kbScroller = isGeneric.value ? scroller.value : null;
  const keyEl = kbScroller ? root.value?.querySelector<HTMLElement>(`[data-key="${id}"]`) : null;
  if (!kbScroller || !keyEl) return;
  const k = keyEl.getBoundingClientRect();
  const s = kbScroller.getBoundingClientRect();
  const style = getComputedStyle(kbScroller);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const visibleRight = s.left + (kbScroller.clientWidth || s.width);
  if (k.left < s.left + padLeft) {
    kbScroller.scrollLeft = Math.max(0, kbScroller.scrollLeft + (k.left - (s.left + padLeft)));
  } else if (k.right > visibleRight - padRight) {
    kbScroller.scrollLeft = kbScroller.scrollLeft + (k.right - (visibleRight - padRight));
  }
}

/** The page may be scrolled so the tab-stop key is off screen; preventScroll kept the page still, so bring the
 *  board into view (instantly, nearest edge) only in that case. Otherwise the next arrow would make the browser jump.
 *  On generic boards, also scroll the keyboard's own horizontal scroller (never the page) so the tab-stop key is visible. */
function revealBoard(id: number) {
  revealInScroller(id);
  const keyEl = root.value?.querySelector<HTMLElement>(`[data-key="${id}"]`);
  const pageScroller = root.value?.closest('.main__scroll');
  if (!keyEl || !pageScroller) return;
  const k = keyEl.getBoundingClientRect();
  const s = pageScroller.getBoundingClientRect();
  if (k.top >= s.top && k.bottom <= s.bottom) return;
  // the frame: a Performance tab's (E) or Lighting's
  (root.value!.closest('.tk__board, .wb__board') ?? root.value!).scrollIntoView({ block: 'nearest', behavior: 'instant' });
}

// The window listeners follow the keyboard's life and, inside a kept-alive tab, its activation (DESIGN E §3.6): a hidden
// tab's keyboard does not take arrow keys or Ctrl+A. Adding the same listener twice is a no-op.
function listen(): void {
  window.addEventListener('keydown', onWindowKey);
  window.addEventListener('blur', cancelDrag);
}
function unlisten(): void {
  window.removeEventListener('keydown', onWindowKey);
  window.removeEventListener('blur', cancelDrag);
  cancelDrag();
}
onMounted(() => {
  ro = new ResizeObserver(([entry]) => {
    width.value = entry.contentRect.width;
    void nextTick(updateOverflow);
  });
  ro.observe(root.value!);
  updateOverflow();
  listen();
});
onActivated(listen);
onDeactivated(unlisten);
onBeforeUnmount(() => {
  ro?.disconnect();
  unlisten();
});

const styleOf = (k: PhysicalKey) => (typeof props.ledStyle === 'function' ? props.ledStyle(k) : props.ledStyle);

/** Plain text of a key's sublabel for its aria-label (sublabelAria overrides when set, even without a visible sublabel). */
function subText(k: PhysicalKey): string {
  if (props.sublabelAria) return props.sublabelAria(k) ?? '';
  const s = props.sublabel?.(k);
  if (!s) return '';
  return typeof s === 'string' ? s.replace(/\n/g, ' ') : s.map((l) => l.text).join(' ');
}

const tabStop = computed(() => focusId.value ?? sel.focused ?? props.keys[0]?.id);
</script>

<template>
  <div
    ref="root"
    class="kb"
    :class="{ 'kb--selectable': selectable, 'kb--pick': !selectable && !!pick, 'kb--overflow': overflowing }"
    role="group"
    :aria-label="t('keyboard.label', { model: device.displayName })"
    :aria-describedby="describedby"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="cancelDrag"
    @lostpointercapture="cancelDrag"
  >
    <p v-if="isGeneric && !keys.length" class="kb__empty" role="status" data-testid="kb-empty">{{ t('mkb.layout.empty') }}</p>
    <PlateWrap v-else :wrap="isGeneric">
      <div ref="plate" class="kb__plate" :style="{ '--u': `${unit}px`, width: `${bounds.width * unit}px`, height: `${bounds.height * unit}px` }">
      <button
        v-for="k in keys"
        :key="k.id"
        type="button"
        class="kb__key"
        :data-key="k.id"
        :tabindex="k.id === tabStop ? 0 : -1"
        :aria-pressed="selectable ? isSelected(k.id) : undefined"
        :aria-label="`${legend ? legend(k) : k.name}${subText(k) ? ` · ${subText(k)}` : ''}${badge?.(k) || badgeIcon?.(k) ? ` · ${badgeTitle?.(k) ?? badge?.(k)}` : ''}${status?.(k) ? ` · ${status(k)}` : ''}${keyFlag(k) ? ` · ${keyFlag(k)!.label}` : ''}`"
        :title="keyFlag(k) ? `${legend ? legend(k) : k.name} · ${keyFlag(k)!.label}` : undefined"
        :style="{ left: `${k.x * unit}px`, top: `${k.y * unit}px`, width: `${k.w * unit}px`, height: `${unit}px` }"
        @keydown="onKeyDown($event, k)"
        @focus="focusId = k.id"
        @click="!selectable && pick?.(k)"
      >
        <Keycap
          :legend="legend ? legend(k) : k.name"
          :sublabel="sublabel?.(k)"
          :badge="badge?.(k)"
          :badge-title="badgeTitle?.(k)"
          :badge-icon="badgeIcon?.(k)"
          :badge-class="badgeClass?.(k)"
          :fill="fill?.(k)"
          :mark="mark?.(k)"
          :color="color?.(k)"
          :led-height="ledHeight"
          :led-style="styleOf(k)"
          :glow="styleOf(k) === 'glow' ? glow?.(k) : undefined"
          :tone="tone?.(k)"
          :state="state?.(k)"
          :selected="(selectable && isSelected(k.id)) || !!marked?.(k)"
          :flashing="flashStore.isFlashing(k.id)"
          :loading="loading"
          :flagged="!!keyFlag(k)"
          :changed="changed?.has(k.id)"
        ><template v-if="$slots.cap" #default><slot name="cap" :key="k" /></template></Keycap>
      </button>
      <div
        v-if="box"
        class="kb__box"
        :style="{
          left: `${Math.min(box.x0, box.x1)}px`,
          top: `${Math.min(box.y0, box.y1)}px`,
          width: `${Math.abs(box.x1 - box.x0)}px`,
          height: `${Math.abs(box.y1 - box.y0)}px`,
        }"
      />
      </div>
    </PlateWrap>
    <p v-if="isGeneric && device.unknown.layoutOverlap" class="kb__note" role="note" data-testid="kb-overlap">{{ t('mkb.layout.overlap') }}</p>
  </div>
</template>

<style scoped>
.kb {
  position: relative;
  width: 100%;
  padding: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-2);
  border-radius: var(--r-panel);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  box-shadow: var(--shadow-case), inset 0 1px 0 var(--line-1);
  user-select: none;
  touch-action: none;
}
.kb__empty {
  margin: var(--s-5) 0;
  color: var(--fg-2);
  font-size: var(--fs-body);
  text-align: center;
}
.kb__note {
  margin: 0;
  color: var(--warn);
  font-size: var(--fs-label);
  text-align: center;
}
/* Generic-only horizontal scroll container (DESIGN MKB §8.8 KB1): expands 10px into .kb's 16px padding on each side
   so the inner 10px padding holds focus/selection rings and the 5px dashed glow outline without adding inner scroll at wide widths. */
.kb__scroll {
  display: flex;
  width: calc(100% + 20px);
  margin: -10px;
  padding: 10px;
  overflow-x: auto;
  overflow-y: hidden;
  scroll-padding-inline: 10px; /* focus scrolling keeps the ring and padding in view */
  overscroll-behavior-x: contain; /* a sideways swipe at the end never chains to the page or browser back/forward */
}
.kb__scroll > .kb__plate { margin-inline: auto; }
.kb__scroll + .kb__note { margin-top: 10px; }
/* A scroll container turns panning back on below .kb's none: without overflow, keep touch box-drag (as AE64). */
.kb:not(.kb--overflow) .kb__scroll { touch-action: none; }
.kb.kb--overflow,
.kb.kb--overflow .kb__scroll,
.kb.kb--overflow .kb__plate,
.kb.kb--overflow .kb__key {
  touch-action: pan-x pan-y; /* sideways scrolls the board, up/down chains to the page; no pinch-zoom (KB1b) */
}
.kb__plate { position: relative; flex: none; }
.kb__key {
  position: absolute;
  padding: 0;
  border: 0;
  background: transparent;
  border-radius: var(--r-key);
  cursor: default;
}
.kb--selectable .kb__key,
.kb--pick .kb__key { cursor: pointer; }
.kb__key:focus-visible { box-shadow: none; }
.kb__key:focus-visible :deep(.cap__face) { box-shadow: var(--focus-ring); }
/* A glowing key keeps its glow under focus and gets an outer dashed --fg-1 outline, so focus never reads as the
   selection ring (solid --acc) or a glow edge; 5px out when the key is also selected (DESIGN A §5). Glow only. */
.kb__key:focus-visible :deep(.cap.cap--glow .cap__face) {
  box-shadow: var(--led-inner), var(--led-halo);
  outline: 2px dashed var(--fg-1);
  outline-offset: 3px;
}
.kb__key:focus-visible :deep(.cap.cap--sel.cap--glow .cap__face) {
  box-shadow: 0 0 0 1px var(--bg-1), 0 0 0 3px var(--acc), var(--led-inner);
  outline-offset: 5px;
}
/* A live-lit face (LED60): the same outline; its box-shadow is written inline from the two rules above. */
.kb__key:focus-visible :deep(.cap .cap__face.cap__face--live) {
  outline: 2px dashed var(--fg-1);
  outline-offset: 3px;
}
.kb__key:focus-visible :deep(.cap.cap--sel .cap__face.cap__face--live) { outline-offset: 5px; }
.kb__key:active :deep(.cap) { transform: translateY(1px); }
.kb__box {
  position: absolute;
  border: 1px solid var(--sel);
  background: color-mix(in srgb, var(--sel) 12%, transparent);
  border-radius: 4px;
  pointer-events: none;
}
</style>
