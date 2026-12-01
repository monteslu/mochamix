import { describe, it, expect } from 'vitest';
import { TickScheduler, PPQN } from './midi-clock.js';

describe('MIDI clock tick scheduler', () => {
  it('24 ticks per beat at the tempo', () => {
    const s = new TickScheduler();
    s.reset(1000, 120); // 500 ms per beat
    const ticks = s.ticksUntil(1490); // one beat of ticks (tick 24 lands at ~1500)
    expect(ticks).toHaveLength(PPQN);
    expect(ticks[0]).toBe(1000);
    expect(ticks[1]! - ticks[0]!).toBeCloseTo(500 / 24, 6);
  });
  it('never repeats or skips across scheduling windows', () => {
    const s = new TickScheduler();
    s.reset(0, 128);
    const a = s.ticksUntil(100);
    const b = s.ticksUntil(250);
    const all = [...a, ...b];
    for (let i = 1; i < all.length; i++) expect(all[i]! - all[i - 1]!).toBeCloseTo(60000 / 128 / 24, 6);
  });
  it('a tempo change keeps the phase (no jump)', () => {
    const s = new TickScheduler();
    s.reset(0, 120);
    const before = s.ticksUntil(100);
    s.setBpm(130);
    const after = s.ticksUntil(200);
    expect(after[0]! - before.at(-1)!).toBeCloseTo(500 / 24, 6); // the already-scheduled step
    expect(after[2]! - after[1]!).toBeCloseTo(60000 / 130 / 24, 6);
  });
});
