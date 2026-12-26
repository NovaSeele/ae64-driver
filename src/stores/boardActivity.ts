// Lightweight reactive readers for boardOps / boardFlow state without importing the board engine
// into the entry chunk (REVIEW-QOL2-STEP3-5ebb265 L1). Never instantiates either store.
import { getActivePinia } from 'pinia';
import type { At } from '../lib/boardRun';
import type { BoardOpsPhase } from './boardOps';

interface BoardOpsStateSlice {
  phase?: BoardOpsPhase;
  progress?: At | null;
}

interface BoardFlowStateSlice {
  dialogMounted?: boolean;
  dialogOpen?: boolean;
}

function boardOpsState(): BoardOpsStateSlice | undefined {
  return getActivePinia()?.state.value.boardOps as BoardOpsStateSlice | undefined;
}

function boardFlowState(): BoardFlowStateSlice | undefined {
  return getActivePinia()?.state.value.boardFlow as BoardFlowStateSlice | undefined;
}

/** Current boardOps phase, or `'idle'` when the store has not been created yet. */
export function boardOpsPhase(): BoardOpsPhase {
  return boardOpsState()?.phase ?? 'idle';
}

/** Current boardOps progress target, or `null` when idle or not yet created. */
export function boardOpsProgress(): At | null {
  return boardOpsState()?.progress ?? null;
}

/** True while boardOps is reading or writing the keyboard. */
export function isBoardOpsRunning(): boolean {
  return boardOpsPhase() !== 'idle';
}

/** True only while BoardChangeDialog is mounted and open on screen. */
export function isBoardFlowDialogVisible(): boolean {
  const flow = boardFlowState();
  return Boolean(flow?.dialogMounted && flow?.dialogOpen);
}
