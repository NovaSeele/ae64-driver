// Review checks for SWL-2 2a (2026-12-23). H-1a, H-1b and H-2 are red on 207eb55.
import { describe, expect, it } from 'vitest';
import { SAVE_GROUP, createGenericMock } from '../src/protocol';
import type { KeyPos } from '../src/protocol';
import { encodePerformance } from '../src/protocol/codec';
import { checkSwitchTarget, createGenericFacts, writeAddressOf } from '../src/protocol/genericWrite';
import type { ArmedSwitch } from '../src/protocol/genericWrite';
import { sharedById } from '../src/data/sharedSwitches';

const K: KeyPos = { row: 1, col: 0 };
const K2: KeyPos = { row: 1, col: 1 };

async function board() {
  const m = createGenericMock('gmax', { latencyMs: 0 });
  await m.getDeviceInfo();
  await m.getProtocolVersion();
  m.setSupport('generic');
  await m.getProfileCount();
  await m.getActiveProfile();
  await m.getRtPrecision();
  for (let r = 0; r <= 5; r++) await m.getLayoutStyle(r);
  const p = await m.getPerformance(K);
  await m.getPerformance(K2);
  await m.readSwitchList();
  m.grantGenericWrites(['perf']);
  m.setGenericBeforeSend(() => {});
  return { m, p };
}
const target = (axisV2Id: number, rangeUm = 3500, coefficient = 19000): ArmedSwitch =>
  ({ profile: 0, row: 1, col: 0, axisV2Id, rangeUm, coefficient, origin: 'list' });

describe('SWL-2 lock, review checks', () => {
  it('H-1a: after an armed frame has left, nothing is written to that key and it is not armed again before it was read', async () => {
    const { m, p } = await board();
    m.armSwitchTarget(target(p.axisV2Id));
    await m.setPerformance(K, { ...p, axisRangeMax: 3500, axisCoefficient: 19000 });
    const sent = m.frameLog.length;
    await expect(m.setPerformance(K, p)).rejects.toThrow();
    expect(() => m.armSwitchTarget(target(p.axisV2Id, 3600))).toThrow();
    expect(m.frameLog.length).toBe(sent);
    const now = await m.getPerformance(K);
    m.armSwitchTarget(target(now.axisV2Id, 3600));
    expect(m.switchArmed).toBe(true);
  });

  it('H-1b: a read-back with another R or c cannot be acknowledged, so the board never saves it', async () => {
    for (const other of [{ axisRangeMax: 3510 }, { axisCoefficient: 19008 }]) {
      const { m, p } = await board();
      const next = { ...p, axisRangeMax: 3500, axisCoefficient: 19000 };
      m.armSwitchTarget(target(p.axisV2Id));
      await m.setPerformance(K, next);
      m.setReplyOverride((req) => (req[0] === 4 && req[1] === 1 && req[2] === 1 && req[3] === 0
        ? [4, 1, ...encodePerformance(K, { ...next, ...other }).slice(2)] : undefined));
      expect(await m.getPerformance(K)).toMatchObject(other);
      const sent = m.frameLog.length;
      expect(() => m.ackReadBack(writeAddressOf(encodePerformance(K, next))!)).toThrow();
      await expect(m.commit(SAVE_GROUP.PERFORMANCE)).rejects.toThrow();
      expect(m.frameLog.length).toBe(sent);
    }
  });

  it('H-2: a target that is refused leaves no earlier target armed', async () => {
    const { m, p } = await board();
    m.armSwitchTarget(target(p.axisV2Id));
    expect(() => m.armSwitchTarget(target(p.axisV2Id, 9000))).toThrow();
    expect(m.switchArmed).toBe(false);
  });

  it('G-L3: a cell that was read but is no key of the layout cannot be a target', () => {
    const s = sharedById(12432)!;
    const facts = createGenericFacts();
    facts.activeProfile = 0;
    facts.switchKind = 'free';
    facts.perf.set('1,0', { mode: 0, axisV2Id: s.id, axisRangeMax: s.rangeMax, axisCoefficient: s.coefficient } as never);
    expect(checkSwitchTarget(target(s.id), facts)).toMatch(/not a key/);
    facts.keyCells.add('1,0');
    expect(checkSwitchTarget(target(s.id), facts)).toBeNull();
  });
});
