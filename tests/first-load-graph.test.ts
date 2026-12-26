// L1 guard: keeps the AE64 board backup/restore engine out of the first-load module graph (src/main.ts)
// and proves boardActivity stays reactive even when boardOps / boardFlow are created after the reader mounts.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { computed, defineComponent, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import {
  boardOpsPhase,
  boardOpsProgress,
  isBoardFlowDialogVisible,
  isBoardOpsRunning,
} from '../src/stores/boardActivity';
import { useBoardFlowStore } from '../src/stores/boardFlow';
import { useBoardOpsStore } from '../src/stores/boardOps';

const SRC_DIR = resolve('src');
const SRC_PREFIX = `${SRC_DIR.replace(/\\/g, '/')}/`;

const FORBIDDEN_MODULES = [
  'stores/boardOps.ts',
  'stores/boardFlow.ts',
  'lib/boardRun.ts',
  'lib/boardPlan.ts',
  'lib/boardSummary.ts',
  'lib/keptCopy.ts',
  'lib/boardBackup.ts',
] as const;

const REQUIRED_MODULES = [
  'App.vue',
  'components/shell/TopBar.vue',
  'stores/boardActivity.ts',
] as const;

function toRel(abs: string): string | null {
  const norm = abs.replace(/\\/g, '/');
  return norm.startsWith(SRC_PREFIX) ? norm.slice(SRC_PREFIX.length) : null;
}

function dirOf(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(0, idx) : '.';
}

function extractVueScripts(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    out.push(m[1]);
  }
  return out;
}

/** Returns relative static value import/re-export specifiers (skips `import type`, all-type named imports, and dynamic `import()`). */
function staticValueSpecifiers(code: string, filename: string): string[] {
  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specs: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        if (!clause.namedBindings.elements.some((el) => !el.isTypeOnly)) continue;
      }
      specs.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        if (!stmt.exportClause.elements.some((el) => !el.isTypeOnly)) continue;
      }
      specs.push(stmt.moduleSpecifier.text);
    }
  }
  return specs;
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const clean = specifier.split('?')[0];
  const base = resolve(dirOf(fromFile), clean);
  const candidates = /\.[a-z0-9]+$/i.test(clean)
    ? [base, `${base}.ts`, `${base}.vue`]
    : [`${base}.ts`, `${base}.tsx`, `${base}.vue`, `${base}.js`, join(base, 'index.ts'), join(base, 'index.js')];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** BFS of static value imports from `entryRel` under `src/`, returning parent pointers for chain reporting. */
function walkStaticGraph(entryRel: string): Map<string, string | null> {
  const entryAbs = join(SRC_DIR, entryRel);
  const entryKey = toRel(entryAbs);
  if (!entryKey) throw new Error(`Entry outside src/: ${entryRel}`);
  const parent = new Map<string, string | null>([[entryKey, null]]);
  const queue: string[] = [entryAbs];

  while (queue.length > 0) {
    const curAbs = queue.shift()!;
    const curRel = toRel(curAbs);
    if (!curRel || !/\.(ts|tsx|vue|js|mjs)$/.test(curAbs)) continue;
    const raw = readFileSync(curAbs, 'utf8');
    const blocks = curAbs.endsWith('.vue') ? extractVueScripts(raw) : [raw];
    for (const block of blocks) {
      for (const spec of staticValueSpecifiers(block, curAbs)) {
        const nextAbs = resolveLocalModule(curAbs, spec);
        if (!nextAbs) continue;
        const nextRel = toRel(nextAbs);
        if (!nextRel) continue;
        if (!parent.has(nextRel)) {
          parent.set(nextRel, curRel);
          queue.push(nextAbs);
        }
      }
    }
  }
  return parent;
}

function chainOf(parent: Map<string, string | null>, target: string): string {
  const chain: string[] = [];
  let cur: string | null | undefined = target;
  while (cur) {
    chain.push(cur);
    cur = parent.get(cur);
  }
  return chain.reverse().join(' -> ');
}

describe('L1: first-load static import graph from src/main.ts', () => {
  it('reaches App.vue, TopBar.vue and stores/boardActivity.ts, and never pulls the AE64 board engine into the first load', () => {
    const graph = walkStaticGraph('main.ts');

    for (const req of REQUIRED_MODULES) {
      expect(graph.has(req), `expected ${req} in static graph from main.ts`).toBe(true);
    }

    const leaks = FORBIDDEN_MODULES
      .filter((mod) => graph.has(mod))
      .map((mod) => `${mod}: ${chainOf(graph, mod)}`);
    expect(leaks, `forbidden modules in first-load graph:\n${leaks.join('\n')}`).toEqual([]);
  });

  it('boardActivity stays reactive in computed() when mounted BEFORE boardOps and boardFlow are created, and never creates either store', async () => {
    const pinia = createPinia() as Pinia & { _e?: { stop(): void } };
    setActivePinia(pinia);

    const Reader = defineComponent({
      setup() {
        const phase = computed(() => boardOpsPhase());
        const progress = computed(() => boardOpsProgress());
        const running = computed(() => isBoardOpsRunning());
        const dlgVisible = computed(() => isBoardFlowDialogVisible());
        return { phase, progress, running, dlgVisible };
      },
      template: '<div :data-phase="phase" :data-running="running" :data-dlg="dlgVisible">{{ progress?.section ?? "" }}:{{ progress?.profile ?? "" }}</div>',
    });

    const w = mount(Reader, { global: { plugins: [pinia] } });
    try {
      // Before either store exists: idle defaults, and reading them MUST NOT instantiate either store.
      expect(w.attributes('data-phase')).toBe('idle');
      expect(w.attributes('data-running')).toBe('false');
      expect(w.attributes('data-dlg')).toBe('false');
      expect(w.text()).toBe(':');
      expect('boardOps' in pinia.state.value).toBe(false);
      expect('boardFlow' in pinia.state.value).toBe(false);

      // First visit of the Profile page creates boardOps and boardFlow AFTER the reader mounted.
      const ops = useBoardOpsStore();
      const flow = useBoardFlowStore();
      expect('boardOps' in pinia.state.value).toBe(true);
      expect('boardFlow' in pinia.state.value).toBe(true);

      ops.phase = 'reading';
      ops.progress = { section: 'lighting', profile: 2 };
      await nextTick();
      expect(w.attributes('data-phase')).toBe('reading');
      expect(w.attributes('data-running')).toBe('true');
      expect(w.text()).toBe('lighting:2');

      flow.setDialogMounted(true);
      flow.dialogOpen = true;
      await nextTick();
      expect(w.attributes('data-dlg')).toBe('true');

      flow.dialogOpen = false;
      ops.phase = 'idle';
      ops.progress = null;
      await nextTick();
      expect(w.attributes('data-phase')).toBe('idle');
      expect(w.attributes('data-running')).toBe('false');
      expect(w.attributes('data-dlg')).toBe('false');
      expect(w.text()).toBe(':');
    } finally {
      w.unmount();
      pinia._e?.stop();
    }
  });
});
