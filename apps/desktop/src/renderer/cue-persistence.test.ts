import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ControlBus,
  standardControls,
  deck as deckGroup,
  DeckKeys,
  MarkerKeys,
  hotcuePositionKey,
  hotcueEnabledKey,
  hotcueColorKey,
  hotcueTypeKey,
  hotcueEndPositionKey,
  HOTCUE_TYPE_LOOP,
  HOTCUE_TYPE_CUE,
} from '@dj/control-bus';
import { CueControl } from '@dj/audio-engine';
import type { StoredCue } from '../shared/ipc.js';
import { cuesFromBus, applyCuesToBus, CuePersistence, CUE_TYPE, soundBounds } from './cue-persistence.js';
import { getDeckTrack } from './deck-state.js';

function freshBus() {
  const bus = new ControlBus();
  for (const c of standardControls(2)) bus.define(c);
  return bus;
}
const g = deckGroup(1);

function setHotcue(bus: ControlBus, n: number, pos: number, color: number, end = -1) {
  bus.set(g, hotcuePositionKey(n), pos);
  bus.set(g, hotcueTypeKey(n), end > pos ? HOTCUE_TYPE_LOOP : HOTCUE_TYPE_CUE);
  bus.set(g, hotcueEndPositionKey(n), end);
  bus.set(g, hotcueColorKey(n), color);
  bus.set(g, hotcueEnabledKey(n), 1);
}

describe('cuesFromBus / applyCuesToBus', () => {
  it('round-trips main cue, hotcues with color+label, saved loops and markers', () => {
    const a = freshBus();
    a.set(g, DeckKeys.cuePoint, 4800);
    setHotcue(a, 1, 1000, 0xff0000);
    setHotcue(a, 3, 20000, 0x00ff00, 44000);
    a.set(g, MarkerKeys.introStartPosition, 0);
    a.set(g, MarkerKeys.introEndPosition, 96000);
    a.set(g, MarkerKeys.outroEndPosition, 900000);
    const labels: Array<string | null> = ['Drop', null, 'Loop A'];

    const rows = cuesFromBus(a, g, labels);
    const b = freshBus();
    const back = applyCuesToBus(b, g, rows);

    expect(b.get(g, DeckKeys.cuePoint)).toBe(4800);
    expect(b.get(g, hotcuePositionKey(1))).toBe(1000);
    expect(b.get(g, hotcueColorKey(1))).toBe(0xff0000);
    expect(b.get(g, hotcueTypeKey(1))).toBe(HOTCUE_TYPE_CUE);
    expect(b.get(g, hotcueTypeKey(3))).toBe(HOTCUE_TYPE_LOOP);
    expect(b.get(g, hotcueEndPositionKey(3))).toBe(44000);
    expect(b.get(g, hotcueEnabledKey(2))).toBe(0);
    expect(back[0]).toBe('Drop');
    expect(back[2]).toBe('Loop A');
    expect(b.get(g, MarkerKeys.introStartPosition)).toBe(0);
    expect(b.get(g, MarkerKeys.introEndPosition)).toBe(96000);
    expect(b.get(g, MarkerKeys.outroStartPosition)).toBe(-1);
    expect(b.get(g, MarkerKeys.outroEndPosition)).toBe(900000);
  });

  it('a default (track start) main cue is not stored', () => {
    const a = freshBus();
    a.set(g, DeckKeys.cuePoint, 0);
    expect(cuesFromBus(a, g, []).some((c) => c.type === CUE_TYPE.main)).toBe(false);
  });
});

describe('CuePersistence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(initial: Record<number, StoredCue[]> = {}) {
    const bus = freshBus();
    const db = new Map<number, StoredCue[]>(Object.entries(initial).map(([k, v]) => [Number(k), v]));
    const writes: number[] = [];
    const p = new CuePersistence(bus, 2, {
      get: async (id) => db.get(id) ?? [],
      set: async (id, cues) => {
        writes.push(id);
        db.set(id, cues);
      },
    });
    // Simulates the engine's load: reset every cue control.
    const load = async (id: number | null) => {
      p.beginLoad(0);
      CueControl.resetForLoad(bus, g);
      await p.restore(0, id);
    };
    return { bus, db, writes, p, load };
  }

  it('restores a track’s stored hotcues on load', async () => {
    const { bus, load } = setup({
      7: [{ type: CUE_TYPE.hotcue, position: 1234, length: 0, hotcue: 0, label: 'Intro', color: 0xabcdef }],
    });
    await load(7);
    expect(bus.get(g, hotcuePositionKey(1))).toBe(1234);
    expect(bus.get(g, hotcueColorKey(1))).toBe(0xabcdef);
    expect(getDeckTrack(0).hotcueLabels[0]).toBe('Intro');
  });

  it('discards a delayed cue read after a different track replaces the deck', async () => {
    const { bus, load, p, writes } = setup({
      7: [{ type: CUE_TYPE.hotcue, position: 1234, length: 0, hotcue: 0, label: 'Old', color: null }],
    });
    const slow = load(7);
    await load(null);
    await slow;
    expect(bus.get(g, hotcueEnabledKey(1))).toBe(0);
    setHotcue(bus, 1, 2000, 0x112233);
    p.flush(0);
    expect(writes).toEqual([]);
  });

  it('edits are debounced into the DB for the loaded track', async () => {
    const { bus, db, load } = setup();
    await load(5);
    setHotcue(bus, 2, 5000, 0x123456);
    expect(db.get(5)).toBeUndefined();
    vi.advanceTimersByTime(500);
    await Promise.resolve();
    expect(db.get(5)?.find((c) => c.hotcue === 1)?.position).toBe(5000);
  });

  it('loading a new track never overwrites the old track’s cues with the reset', async () => {
    const { bus, db, load } = setup();
    await load(1);
    setHotcue(bus, 1, 9999, 0x111111);
    await load(2); // flushes track 1's pending save, then resets the deck
    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(db.get(1)?.[0]?.position).toBe(9999);
    expect(db.get(2)).toBeUndefined(); // nothing to save, nothing written
  });

  it('applying stored cues does not trigger a write-back', async () => {
    const { writes, load } = setup({
      3: [{ type: CUE_TYPE.main, position: 100, length: 0, hotcue: -1, label: null, color: null }],
    });
    await load(3);
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual([]);
  });

  it('setLabel persists the label', async () => {
    const { bus, db, p, load } = setup();
    await load(9);
    setHotcue(bus, 1, 10, 0xff);
    p.setLabel(0, 0, '  Vocal in ');
    vi.advanceTimersByTime(500);
    await Promise.resolve();
    expect(db.get(9)?.[0]?.label).toBe('Vocal in');
  });

  it('tracks with no library id are never written', async () => {
    const { bus, writes, load } = setup();
    await load(null);
    setHotcue(bus, 1, 10, 0xff);
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual([]);
  });
});

describe('auto intro/outro from silence', () => {
  it('soundBounds finds the first/last frame above -60 dBFS', () => {
    const a = new Float32Array(100);
    a[10] = 0.0005; // below threshold
    a[12] = -0.01;
    a[90] = 0.5;
    expect(soundBounds([a], 100)).toEqual({ first: 12, last: 90 });
    expect(soundBounds([new Float32Array(10)], 10)).toEqual({ first: -1, last: -1 });
  });

  it('restore places intro start / outro end only when not stored', async () => {
    vi.useFakeTimers();
    const bus = freshBus();
    const p = new CuePersistence(bus, 2, {
      get: async (id) =>
        id === 2 ? [{ type: CUE_TYPE.intro, position: 500, length: 0, hotcue: -1, label: null, color: null }] : [],
      set: async () => {},
    });
    CueControl.resetForLoad(bus, g);
    await p.restore(0, 1, { first: 100, last: 9000 });
    expect(bus.get(g, MarkerKeys.introStartPosition)).toBe(100);
    expect(bus.get(g, MarkerKeys.outroEndPosition)).toBe(9000);
    p.beginLoad(0);
    CueControl.resetForLoad(bus, g);
    await p.restore(0, 2, { first: 100, last: 9000 });
    expect(bus.get(g, MarkerKeys.introStartPosition)).toBe(500); // stored wins
    vi.useRealTimers();
  });
});
