// Pinia store for SWL step 3: single intake for returned `#swl=` lists and pasted lists/HARs,
// foreign-token / no-board confirmation state, result banner state, and sending state.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import {
  acceptsImport,
  buildSwitchPayload,
  getSwitchList,
  listResult,
  matchesSwitchListToken,
  normalizeBoardHex,
  onPendingList,
  parsePasted,
  parseReturned,
  saveSwitchList,
  sendSwitchData,
  serializeForCopy,
  takePendingList,
  usableRowCount,
  wasSwitchDataSent,
} from '../swl';
import type { ParsedSwlList, SendSwitchResult, SendableSwl } from '../swl';
import { PUBLIC_BOARD_NAMES, hex4 } from '../protocol/genericName';
import { modelName, modelOf } from '../protocol/model';
import { saveFile } from '../kbi/save';
import { useDeviceStore } from './device';

export interface PendingConfirm {
  reason: 'foreign' | 'noBoard';
  parsed: SendableSwl;
}

export type SwitchListResultState =
  | { kind: 'unreadable' }
  | { kind: 'noBoard' }
  | { kind: 'ae64'; board: string }
  | { kind: 'saveFailed'; board: string; parsed: ParsedSwlList }
  | {
      kind: 'used';
      board: string;
      count: number;
      parsed: ParsedSwlList;
      shareState: 'idle' | 'sending' | 'sent';
    }
  | { kind: 'sending'; board: string; parsed: SendableSwl }
  | { kind: 'sent'; board: string; parsed: SendableSwl }
  | {
      kind: 'sendFailed';
      why: Extract<SendSwitchResult, { ok: false }>['why'];
      board: string;
      parsed: SendableSwl;
      fromUsed: boolean;
      count?: number;
    };

// Module-level handle so recreating Pinia across tests replaces rather than leaks the fragment listener.
let stopActivePending: (() => void) | null = null;

export const useSwitchListStore = defineStore('switchList', () => {
  const device = useDeviceStore();

  const pendingConfirm = ref<PendingConfirm | null>(null);
  const result = ref<SwitchListResultState | null>(null);
  const sending = ref(false);

  let started = false;
  let opSeq = 0;

  function connectedBoardHex(): string | null {
    return device.connected ? normalizeBoardHex(device.info?.boardIdHex) : null;
  }

  /** Reactive display name for a board id: connected device's displayName when matching, else known model/public name, else uppercase hex. */
  function boardDisplayName(boardHex: string): string {
    const board = normalizeBoardHex(boardHex) ?? boardHex.toLowerCase();
    if (connectedBoardHex() === board) return device.displayName;
    const ae64 = modelOf({ boardIdHex: board });
    if (ae64) return modelName(ae64);
    if (Object.hasOwn(PUBLIC_BOARD_NAMES, board)) return PUBLIC_BOARD_NAMES[board];
    return board.toUpperCase();
  }

  /** True when a different keyboard is currently connected than `boardHex`. */
  function isOtherBoard(boardHex: string): boolean {
    const connected = connectedBoardHex();
    const board = normalizeBoardHex(boardHex);
    return Boolean(connected && board && connected !== board);
  }

  function currentVidPidFor(boardHex: string): string | null {
    const id = device.transport?.identity;
    if (!id || connectedBoardHex() !== boardHex) return null;
    return `${hex4(id.vendorId)}:${hex4(id.productId)}`.toLowerCase();
  }

  async function ingestConfirmed(parsed: SendableSwl): Promise<void> {
    const seq = ++opSeq;
    sending.value = false;
    pendingConfirm.value = null;

    if (!acceptsImport(parsed.board)) {
      result.value = { kind: 'ae64', board: parsed.board };
      return;
    }

    const verdict = listResult(parsed);

    if (parsed.kind === 'list') {
      if (verdict === 'used') {
        const saved = saveSwitchList(parsed.board, {
          from: parsed.from,
          kind: parsed.listKind,
          rows: parsed.rows,
        });
        if (!saved) {
          result.value = { kind: 'saveFailed', board: parsed.board, parsed };
          return;
        }
        result.value = {
          kind: 'used',
          board: parsed.board,
          count: parsed.rows.length,
          parsed,
          shareState: wasSwitchDataSent(parsed) ? 'sent' : 'idle',
        };
        return;
      }
      // Unusable list (v1 or zero usable rows): never overwrite an already-stored usable list for this board.
      const existing = getSwitchList(parsed.board);
      const hasUsableExisting = existing !== null && usableRowCount(existing.rows, existing.kind) > 0;
      if (!hasUsableExisting) {
        saveSwitchList(parsed.board, {
          from: parsed.from,
          kind: parsed.listKind,
          rows: parsed.rows,
        });
      }
    }

    // Not usable (shape, v1, or zero usable rows): send automatically; "Đã gửi" only after server OK.
    sending.value = true;
    result.value = { kind: 'sending', board: parsed.board, parsed };
    const res = await sendSwitchData(parsed, { vidPid: currentVidPidFor(parsed.board) });
    if (seq !== opSeq) return;
    sending.value = false;
    if (res.ok) {
      result.value = { kind: 'sent', board: parsed.board, parsed };
    } else {
      result.value = {
        kind: 'sendFailed',
        why: res.why,
        board: parsed.board,
        parsed,
        fromUsed: false,
      };
    }
  }

  function receiveReturned(raw: string): void {
    const parsed = parseReturned(raw);
    if (parsed.kind === 'unreadable') {
      opSeq++;
      sending.value = false;
      pendingConfirm.value = null;
      result.value = { kind: 'unreadable' };
      return;
    }
    if (!matchesSwitchListToken(parsed.token)) {
      pendingConfirm.value = { reason: 'foreign', parsed };
      return;
    }
    void ingestConfirmed(parsed);
  }

  function consumePending(): void {
    const raw = takePendingList();
    if (raw === null) return;
    receiveReturned(raw);
  }

  /** Subscribes once to `#swl=` arrivals and processes any payload captured before mount. */
  function start(): void {
    if (started) return;
    started = true;
    stopActivePending?.();
    stopActivePending = onPendingList(consumePending);
    consumePending();
  }

  /** Takes pasted bookmark JSON/URL, getAxisListV3 response, or HAR text. */
  function paste(text: string): void {
    const parsed = parsePasted(text, connectedBoardHex());
    if (parsed.kind === 'unreadable') {
      opSeq++;
      sending.value = false;
      pendingConfirm.value = null;
      result.value = { kind: 'unreadable' };
      return;
    }
    if (parsed.kind === 'list' && parsed.needsBoard) {
      if (!parsed.board) {
        opSeq++;
        sending.value = false;
        pendingConfirm.value = null;
        result.value = { kind: 'noBoard' };
        return;
      }
      if (!acceptsImport(parsed.board)) {
        opSeq++;
        sending.value = false;
        pendingConfirm.value = null;
        result.value = { kind: 'ae64', board: parsed.board };
        return;
      }
      pendingConfirm.value = { reason: 'noBoard', parsed };
      return;
    }
    void ingestConfirmed(parsed);
  }

  function acceptPending(): void {
    const pending = pendingConfirm.value;
    if (!pending) return;
    pendingConfirm.value = null;
    void ingestConfirmed(pending.parsed);
  }

  function dismissPending(): void {
    pendingConfirm.value = null;
  }

  /** Sends the current usable list on user click, or retries a failed send. Ignores re-entrant presses. */
  async function sendCurrent(): Promise<void> {
    if (sending.value) return;
    const cur = result.value;
    if (!cur) return;

    if (cur.kind === 'used') {
      if (cur.shareState === 'sent' || wasSwitchDataSent(cur.parsed)) {
        result.value = { ...cur, shareState: 'sent' };
        return;
      }
      const seq = ++opSeq;
      sending.value = true;
      result.value = { ...cur, shareState: 'sending' };
      const res = await sendSwitchData(cur.parsed, { vidPid: currentVidPidFor(cur.board) });
      if (seq !== opSeq) return;
      sending.value = false;
      if (res.ok) {
        result.value = { ...cur, shareState: 'sent' };
      } else {
        result.value = {
          kind: 'sendFailed',
          why: res.why,
          board: cur.board,
          parsed: cur.parsed,
          fromUsed: true,
          count: cur.count,
        };
      }
      return;
    }

    if (cur.kind === 'sendFailed') {
      const seq = ++opSeq;
      sending.value = true;
      const res = await sendSwitchData(cur.parsed, { vidPid: currentVidPidFor(cur.board) });
      if (seq !== opSeq) return;
      sending.value = false;
      if (res.ok) {
        if (cur.fromUsed) {
          result.value = {
            kind: 'used',
            board: cur.board,
            count: cur.count ?? (cur.parsed.kind === 'list' ? cur.parsed.rows.length : 0),
            parsed: cur.parsed as ParsedSwlList,
            shareState: 'sent',
          };
        } else {
          result.value = { kind: 'sent', board: cur.board, parsed: cur.parsed };
        }
      } else {
        result.value = { ...cur, why: res.why };
      }
    }
  }

  /** Saves the current list/shape locally (no token, no serial) for manual sharing. */
  function saveCurrentFile(): boolean {
    const cur = result.value;
    if (!cur || !('parsed' in cur)) return false;
    const body = buildSwitchPayload(cur.parsed, { vidPid: currentVidPidFor(cur.board) })
      ?? serializeForCopy(cur.parsed);
    saveFile(`everdriver-switches-${cur.board.toUpperCase()}.json`, body);
    return true;
  }

  /** Returns token-free JSON for "Chép danh sách", or null if the current result holds no list/shape. */
  function copyText(): string | null {
    const cur = result.value;
    if (!cur || !('parsed' in cur)) return null;
    return serializeForCopy(cur.parsed);
  }

  function clearResult(): void {
    opSeq++;
    sending.value = false;
    result.value = null;
  }

  /** Drops an active "used" banner when the user deletes that board's stored list. */
  function clearIfUsedFor(boardHex: string): void {
    const board = normalizeBoardHex(boardHex);
    if (board && result.value?.kind === 'used' && result.value.board === board) {
      clearResult();
    }
  }

  return {
    pendingConfirm,
    result,
    sending,
    start,
    paste,
    acceptPending,
    dismissPending,
    sendCurrent,
    saveCurrentFile,
    copyText,
    clearResult,
    clearIfUsedFor,
    boardDisplayName,
    isOtherBoard,
  };
});
