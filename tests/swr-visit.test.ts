// @vitest-environment node
// Runner visit against a fake browser: what it must not click when the page gives no answer.
import { describe, expect, it } from 'vitest';
import { PRODUCTION_CONFIG } from '../server/switch-runner/config.mjs';
import { runVisit } from '../server/switch-runner/lib/visit.mjs';

const never = (): Promise<never> => new Promise<never>(() => {});

/** The parts of Playwright that runVisit uses. Records which buttons were looked for and clicked. */
function fakeBrowser(answers: { read: () => Promise<unknown>; connectVisible: () => Promise<boolean> }) {
  const looked: string[] = [];
  const clicked: string[] = [];
  const page = {
    on() {},
    mainFrame: () => null,
    goto: async () => null,
    evaluate: answers.read,
    getByText(re: RegExp) {
      const name = re.test('Connect Now') ? 'Connect Now' : 'Add Device';
      const loc = {
        filter: () => loc,
        first: () => loc,
        isVisible: () => {
          looked.push(name);
          return name === 'Connect Now' ? answers.connectVisible() : Promise.resolve(true);
        },
        click: async () => { clicked.push(name); },
      };
      return loc;
    },
  };
  const context = {
    on() {},
    routeWebSocket: async () => {},
    addInitScript: async () => {},
    route: async () => {},
    newPage: async () => page,
  };
  const chromium = { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
  return { chromium, looked, clicked };
}

const CONFIG = {
  ...PRODUCTION_CONFIG,
  visitTimeoutMs: 1_000,
  spareAfterMs: 5_000,
  spareNoClickMs: 5_000,
  pollMs: 5,
  readTimeoutMs: 30,
  clickTimeoutMs: 30,
};
const JOB = { board: '00300009', vidPid: '1ca63009' };
const emptyPage = async () => ({ piniaBoard: null, list: null });

describe('switch-runner visit with a fake browser', () => {
  it('clicks "Add Device" when "Connect Now" is surely not there', async () => {
    const f = fakeBrowser({ read: emptyPage, connectVisible: async () => false });
    expect(await runVisit(JOB, CONFIG, { chromium: f.chromium })).toEqual({ ok: false, reason: 'timeout' });
    expect(f.clicked).toEqual(['Add Device']);
  });

  it('clicks nothing while it is unknown whether "Connect Now" is there', async () => {
    const f = fakeBrowser({ read: emptyPage, connectVisible: never });
    expect(await runVisit(JOB, CONFIG, { chromium: f.chromium })).toEqual({ ok: false, reason: 'timeout' });
    expect(f.looked).toContain('Connect Now');
    expect(f.looked).not.toContain('Add Device');
    expect(f.clicked).toEqual([]);
  });

  it('neither looks for nor clicks a button while the page does not answer a read', async () => {
    const f = fakeBrowser({ read: never, connectVisible: async () => true });
    expect(await runVisit(JOB, CONFIG, { chromium: f.chromium })).toEqual({ ok: false, reason: 'timeout' });
    expect(f.looked).toEqual([]);
    expect(f.clicked).toEqual([]);
  });
});
