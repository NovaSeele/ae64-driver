// Pinia store for one-button server switch-list fetching (OBL part C).
// Lives outside any component so leaving the page (tab switch or route change) never stops a job.
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref, watch } from 'vue';
import {
  SWL_SERVER_TIMEOUT_MS,
  askServerList,
  getServerList,
  getSwitchList,
  normalizeBoardHex,
  saveSwitchList,
  serverListTarget,
  usableRowCount,
} from '../swl';
import type { ServerSwitchList, StoredSwitchList, SwitchListTarget } from '../swl';
import { useToast } from '../components/ui/toast';
import { t as tr } from '../i18n/vi';
import { useDeviceStore } from './device';
import { useSwitchListStore } from './switchList';

export const POLL_INTERVAL_MS = 2_000;
export const POLL_MAX_MS = 210_000;

export type SwitchFetchStatus = 'idle' | 'working' | 'none' | 'failed';

interface ActiveJob {
  board: string;
  key: string;
  fromClick: boolean;
  name: string;
  startedAt: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout> | null;
  controller: AbortController;
}

function sameServerList(existing: StoredSwitchList | null, next: ServerSwitchList): boolean {
  if (!existing || existing.source !== 'server') return false;
  if (existing.from !== next.from || existing.kind !== next.listKind) return false;
  if (existing.rows.length !== next.rows.length) return false;
  for (let i = 0; i < existing.rows.length; i++) {
    const a = existing.rows[i];
    const b = next.rows[i];
    if (
      a.id !== b.id
      || a.rangeUm !== b.rangeUm
      || a.coefficient !== b.coefficient
      || a.name !== b.name
      || a.group !== b.group
      || a.color !== b.color
    ) {
      return false;
    }
  }
  return true;
}

function usableHandList(board: string): StoredSwitchList | null {
  const existing = getSwitchList(board);
  if (existing === null || existing.source === 'server') return null;
  return usableRowCount(existing.rows, existing.kind) > 0 ? existing : null;
}

function hasUsableHandList(board: string): boolean {
  return usableHandList(board) !== null;
}

/** A click replaces an older list brought by hand, never one brought while the server was working. */
function handListStays(job: ActiveJob): boolean {
  const hand = usableHandList(job.board);
  return hand !== null && (!job.fromClick || hand.at >= job.startedAt);
}

export const useSwitchFetchStore = defineStore('switchFetch', () => {
  const device = useDeviceStore();

  const states = ref<Record<string, SwitchFetchStatus>>({});
  const checkedTransports = new WeakSet<object>();
  const activeJobs = new Map<string, ActiveJob>();
  const visibleBlocks = new Map<string, number>();

  /** Eligible server target for the currently connected keyboard, or null. */
  const target = computed<SwitchListTarget | null>(() => {
    if (!device.connected) return null;
    if (device.support !== 'generic') return null;
    if (device.demo) return null;
    if (device.switchKind !== 'free') return null;
    const id = device.transport?.identity;
    if (!id) return null;
    return serverListTarget({
      board: device.info?.boardIdHex,
      vendorId: id.vendorId,
      productId: id.productId,
    });
  });

  const eligible = computed(() => target.value !== null);

  function setState(board: string, next: SwitchFetchStatus): void {
    if (next === 'idle') {
      if (!Object.prototype.hasOwnProperty.call(states.value, board)) return;
      const copy = { ...states.value };
      delete copy[board];
      states.value = copy;
      return;
    }
    if (states.value[board] === next) return;
    states.value = { ...states.value, [board]: next };
  }

  function statusOf(board: string | null | undefined): SwitchFetchStatus {
    const norm = normalizeBoardHex(board);
    if (!norm) return 'idle';
    return states.value[norm] ?? 'idle';
  }

  function isConnectedBoard(board: string): boolean {
    return device.connected && normalizeBoardHex(device.info?.boardIdHex) === board;
  }

  function registerVisible(board: string): void {
    const norm = normalizeBoardHex(board);
    if (!norm) return;
    visibleBlocks.set(norm, (visibleBlocks.get(norm) ?? 0) + 1);
  }

  function unregisterVisible(board: string): void {
    const norm = normalizeBoardHex(board);
    if (!norm) return;
    const next = (visibleBlocks.get(norm) ?? 0) - 1;
    if (next <= 0) visibleBlocks.delete(norm);
    else visibleBlocks.set(norm, next);
  }

  function isBlockVisible(board: string): boolean {
    return (visibleBlocks.get(board) ?? 0) > 0;
  }

  function clearJob(job: ActiveJob, nextState: SwitchFetchStatus): void {
    if (job.timer !== null) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    if (activeJobs.get(job.board) === job) {
      activeJobs.delete(job.board);
    }
    setState(job.board, nextState);
  }

  function finishWithOutcome(job: ActiveJob, outcome: 'none' | 'failed'): void {
    if (handListStays(job)) {
      clearJob(job, 'idle');
      return;
    }
    clearJob(job, outcome);
    if (!job.fromClick) return;
    if (!isConnectedBoard(job.board)) return;
    if (isBlockVisible(job.board)) return;
    useToast().show(
      tr(outcome === 'none' ? 'swl.fetch.none' : 'swl.fetch.failed'),
      outcome === 'none' ? 'info' : 'warn',
    );
  }

  function finishWithList(job: ActiveJob, list: ServerSwitchList): void {
    if (handListStays(job)) {
      clearJob(job, 'idle');
      return;
    }
    const existing = getSwitchList(job.board);
    const needSave = !sameServerList(existing, list);
    const saved = needSave
      ? saveSwitchList(job.board, {
          from: list.from,
          kind: list.listKind,
          rows: list.rows,
          source: 'server',
        })
      : true;
    if (!saved) {
      finishWithOutcome(job, 'failed');
      return;
    }
    clearJob(job, 'idle');
    useSwitchListStore().clearIfUsedFor(job.board);
    if (job.fromClick) {
      useToast().show(tr('swl.res.used', { n: list.rows.length, name: job.name }), 'success');
    }
  }

  function schedulePoll(job: ActiveJob): void {
    if (activeJobs.get(job.board) !== job) return;
    const remaining = job.deadline - Date.now();
    if (remaining <= 0) {
      finishWithOutcome(job, 'failed');
      return;
    }
    const wait = Math.min(POLL_INTERVAL_MS, remaining);
    job.timer = setTimeout(() => {
      job.timer = null;
      void runPoll(job);
    }, wait);
  }

  async function runPoll(job: ActiveJob): Promise<void> {
    if (activeJobs.get(job.board) !== job) return;
    const remaining = job.deadline - Date.now();
    if (remaining <= 0) {
      finishWithOutcome(job, 'failed');
      return;
    }

    const ans = await getServerList(job.key, {
      signal: job.controller.signal,
      timeoutMs: Math.min(SWL_SERVER_TIMEOUT_MS, remaining),
    });
    if (activeJobs.get(job.board) !== job) return;

    if (ans.kind === 'list') {
      finishWithList(job, ans.list);
      return;
    }
    if (ans.kind === 'wait') {
      schedulePoll(job);
      return;
    }
    if (ans.kind === 'none') {
      finishWithOutcome(job, ans.last === 'maker_has_none' ? 'none' : 'failed');
      return;
    }
    if (ans.why === 'network') {
      schedulePoll(job);
      return;
    }
    finishWithOutcome(job, 'failed');
  }

  function startJob(tgt: SwitchListTarget, fromClick: boolean, name: string): ActiveJob {
    const startedAt = Date.now();
    const job: ActiveJob = {
      board: tgt.board,
      key: tgt.key,
      fromClick,
      name,
      startedAt,
      deadline: startedAt + POLL_MAX_MS,
      timer: null,
      controller: new AbortController(),
    };
    activeJobs.set(tgt.board, job);
    setState(tgt.board, 'working');
    return job;
  }

  /** Automatic GET once per transport object after a generic board connects with switchKind === 'free'. */
  async function checkCurrent(): Promise<void> {
    const t = device.transport;
    const tgt = target.value;
    if (!t || !tgt) return;
    if (checkedTransports.has(t)) return;
    checkedTransports.add(t);

    if (activeJobs.has(tgt.board)) return;
    if (hasUsableHandList(tgt.board)) return;

    const ans = await getServerList(tgt.key);
    if (activeJobs.has(tgt.board)) return;

    if (ans.kind === 'list') {
      if (hasUsableHandList(tgt.board)) return;
      const existing = getSwitchList(tgt.board);
      if (!sameServerList(existing, ans.list)) {
        saveSwitchList(tgt.board, {
          from: ans.list.from,
          kind: ans.list.listKind,
          rows: ans.list.rows,
          source: 'server',
        });
      }
      setState(tgt.board, 'idle');
      return;
    }

    if (ans.kind === 'wait') {
      const job = startJob(tgt, false, '');
      schedulePoll(job);
    }
  }

  /** User-clicked fetch: POST /api/switch-lists, then poll GET every 2 s up to 210 s (150 s visit, 30 s gap, reserve). One job per board. */
  async function requestCurrent(): Promise<void> {
    const tgt = target.value;
    if (!tgt) return;
    if (activeJobs.has(tgt.board)) return;

    const name = device.displayName;
    const job = startJob(tgt, true, name);

    const ans = await askServerList(tgt.board, tgt.vidPid, {
      signal: job.controller.signal,
      timeoutMs: Math.min(SWL_SERVER_TIMEOUT_MS, POLL_MAX_MS),
    });
    if (activeJobs.get(tgt.board) !== job) return;

    if (ans.kind === 'list') {
      finishWithList(job, ans.list);
      return;
    }
    if (ans.kind === 'wait') {
      schedulePoll(job);
      return;
    }
    if (ans.kind === 'none') {
      finishWithOutcome(job, ans.last === 'maker_has_none' ? 'none' : 'failed');
      return;
    }
    finishWithOutcome(job, 'failed');
  }

  function stopAll(): void {
    for (const job of activeJobs.values()) {
      if (job.timer !== null) clearTimeout(job.timer);
      job.controller.abort();
    }
    activeJobs.clear();
    visibleBlocks.clear();
  }

  watch(
    () => [device.transport, target.value?.key ?? null] as const,
    ([t, key]) => {
      if (t && key) void checkCurrent();
    },
    { immediate: true },
  );

  onScopeDispose(stopAll);

  return {
    states,
    target,
    eligible,
    statusOf,
    checkCurrent,
    requestCurrent,
    registerVisible,
    unregisterVisible,
    stopAll,
  };
});
