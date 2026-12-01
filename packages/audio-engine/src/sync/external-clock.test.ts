import { describe, it, expect } from 'vitest';
import { ControlBus, standardControls, deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { SyncController, externalAlignedFrame } from './sync-controller.js';

const SR = 48000;

describe('external clock (Ableton Link) sync', () => {
  it('externalAlignedFrame puts the deck on the clock bar phase, nearest move', () => {
    const g = { firstBeatFrame: 1000, framesPerBeat: 24000 };
    // deck at beat 5.0 (bar phase 1), clock at bar phase 3.5 -> move +2.5 beats (nearest is -1.5)
    const f = g.firstBeatFrame + 5 * g.framesPerBeat;
    const t = externalAlignedFrame(g, f, 7.5, 4);
    expect((t - g.firstBeatFrame) / g.framesPerBeat).toBeCloseTo(3.5, 6);
    // never before the track start
    expect(externalAlignedFrame(g, 0, 3, 4)).toBeGreaterThanOrEqual(0);
  });

  function rig() {
    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const g1 = deckGroup(1);
    bus.set(g1, DeckKeys.fileBpm, 125);
    bus.set(g1, DeckKeys.firstBeatFrame, 0);
    bus.set(g1, DeckKeys.trackSamples, SR * 300);
    let pos = SR * 10;
    const rates: number[] = [];
    const seeks: number[] = [];
    const sc = new SyncController({
      bus,
      numDecks: 2,
      sampleRate: SR,
      setRateRatio: (_d, r) => rates.push(r),
      positionFrames: () => pos,
      trackFrames: () => SR * 300,
      seekFrames: (_d, f) => {
        seeks.push(f);
        pos = f;
      },
    });
    return { bus, g1, sc, rates, seeks, setPos: (p: number) => (pos = p) };
  }

  it('SYNC locks a deck to the clock tempo and bar phase', () => {
    const { bus, g1, sc, rates, seeks } = rig();
    sc.setExternalClock(() => ({ bpm: 120, beat: 42.25, quantum: 4 }));
    bus.set(g1, DeckKeys.syncEnabled, 1);
    expect(rates.at(-1)).toBeCloseTo(120 / 125, 9);
    const fpb = (60 / 125) * SR;
    const idx = seeks.at(-1)! / fpb;
    expect(((idx % 4) + 4) % 4).toBeCloseTo(42.25 % 4, 6);
  });

  it('a deck that drifts gets a small bounded trim, none when in phase', () => {
    const { bus, g1, sc, rates, setPos } = rig();
    bus.set(g1, DeckKeys.syncEnabled, 1);
    bus.set(g1, DeckKeys.play, 1);
    const fpb = (60 / 125) * SR;
    setPos(40 * fpb);
    sc.setExternalClock(() => ({ bpm: 120, beat: 40, quantum: 4 }));
    sc.tick();
    expect(rates.at(-1)).toBeCloseTo(120 / 125, 9);
    sc.setExternalClock(() => ({ bpm: 120, beat: 40.2, quantum: 4 })); // deck 0.2 beat behind
    sc.tick();
    const r = rates.at(-1)! / (120 / 125);
    expect(r).toBeGreaterThan(1);
    expect(r).toBeLessThanOrEqual(1.003 + 1e-9);
  });

  it('an explicit deck leader overrides the clock', () => {
    const { bus, g1, sc, rates } = rig();
    const g2 = deckGroup(2);
    bus.set(g2, DeckKeys.fileBpm, 130);
    bus.set(g2, DeckKeys.syncLeader, 1);
    sc.setExternalClock(() => ({ bpm: 120, beat: 0, quantum: 4 }));
    bus.set(g1, DeckKeys.syncEnabled, 1);
    expect(rates.at(-1)).toBeCloseTo(130 / 125, 9);
  });
});
