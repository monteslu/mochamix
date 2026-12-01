import { describe, it, expect } from 'vitest';
import { ControlBus, standardControls, deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { LoopControl } from './loop-control.js';

function setup(slipOn = false) {
  const bus = new ControlBus();
  for (const c of standardControls(2)) bus.define(c);
  const g = deckGroup(1);
  bus.set(g, DeckKeys.fileBpm, 120);
  bus.set(g, DeckKeys.slipEnabled, slipOn ? 1 : 0);
  const loops: Array<[number, number, boolean]> = [];
  new LoopControl({
    bus,
    group: g,
    sampleRate: 48000,
    positionFrames: () => 96000,
    trackFrames: () => 48000 * 300,
    applyLoop: (s, e, en) => loops.push([s, e, en]),
    enableLoop: (en) => loops.push([-1, -1, en]),
  });
  return { bus, g, loops };
}

describe('beatlooproll is a slip roll', () => {
  it('press turns slip on + loops; release exits the loop and slip off (snap to ghost)', () => {
    const { bus, g, loops } = setup();
    bus.set(g, DeckKeys.beatloopSize, 1);
    bus.set(g, DeckKeys.beatlooprollActivate, 1);
    expect(bus.get(g, DeckKeys.slipEnabled)).toBe(1);
    expect(loops.at(-1)).toEqual([96000, 96000 + 24000, true]);
    bus.set(g, DeckKeys.beatlooprollActivate, 0);
    expect(bus.get(g, DeckKeys.loopEnabled)).toBe(0);
    expect(bus.get(g, DeckKeys.slipEnabled)).toBe(0);
  });

  it('a DJ who already had slip on keeps it after the roll', () => {
    const { bus, g } = setup(true);
    bus.set(g, DeckKeys.beatlooprollActivate, 1);
    bus.set(g, DeckKeys.beatlooprollActivate, 0);
    expect(bus.get(g, DeckKeys.slipEnabled)).toBe(1);
  });
});

import { beatsFromDownbeats } from '../sync/beatmap.js';
describe('flexible grid in loops / beat jumps', () => {
  it('a 1-beat loop on a variable-tempo track uses the LOCAL beat length', () => {
    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const g = deckGroup(1);
    bus.set(g, DeckKeys.fileBpm, 120); // average says 24000 frames/beat
    const map = beatsFromDownbeats([0, 80000, 200000]); // bar 1: 20000/beat, bar 2: 30000/beat
    const loops: Array<[number, number, boolean]> = [];
    let pos = 100000; // inside bar 2
    new LoopControl({
      bus,
      group: g,
      sampleRate: 48000,
      positionFrames: () => pos,
      trackFrames: () => 48000 * 300,
      applyLoop: (s, e, en) => loops.push([s, e, en]),
      enableLoop: () => {},
      seekFrames: (f) => (pos = f),
      beatMap: () => map,
    });
    bus.set(g, DeckKeys.beatloopSize, 1);
    bus.set(g, DeckKeys.beatloopActivate, 1);
    const [s, e] = loops.at(-1)!;
    expect(e - s).toBeCloseTo(30000, 0);
    bus.set(g, DeckKeys.beatjump, -1);
    // 100000 is 2/3 through its beat (80000..110000); one beat back = 2/3 through the shorter
    // previous beat (60000..80000)
    expect(pos).toBeCloseTo(73333.33, 0);
  });
});
