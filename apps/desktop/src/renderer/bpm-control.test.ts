import { describe, it, expect, beforeEach } from 'vitest';
import { ControlBus, standardControls, deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { BpmControl, TapTempo, grid } from './bpm-control.js';
import { setDeckTrack } from './deck-state.js';

// Mixxx-style BPM editing: Double/Halve fix octave errors, setBpm sets exact, bpm_lock
// freezes it, and every edit persists to the library row + updates the live deck.

function setup() {
  const bus = new ControlBus();
  for (const c of standardControls(2)) bus.define(c);
  const persisted: Array<{ id: number; bpm: number; locked: boolean }> = [];
  const ctl = new BpmControl({
    bus,
    numDecks: 2,
    persist: (id, bpm, locked) => persisted.push({ id, bpm, locked }),
  });
  const g = deckGroup(1);
  bus.set(g, DeckKeys.fileBpm, 88);
  setDeckTrack(0, { libraryId: 42 });
  return { bus, ctl, persisted, g, bpm: () => bus.get(g, DeckKeys.fileBpm) };
}

describe('BpmControl', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });

  it('beats_set_double doubles the deck BPM and persists', () => {
    s.bus.set(s.g, DeckKeys.beatsSetDouble, 1);
    expect(s.bpm()).toBe(176);
    expect(s.persisted.at(-1)).toMatchObject({ id: 42, bpm: 176 });
    expect(s.bus.get(s.g, DeckKeys.beatsSetDouble)).toBe(0); // pulse reset
  });

  it('beats_set_halve halves the deck BPM', () => {
    s.bus.set(s.g, DeckKeys.fileBpm, 176);
    s.bus.set(s.g, DeckKeys.beatsSetHalve, 1);
    expect(s.bpm()).toBe(88);
  });

  it('setBpm sets an exact value (clamped) and persists', () => {
    s.ctl.setBpm(0, 124.5);
    expect(s.bpm()).toBe(124.5);
    expect(s.persisted.at(-1)).toMatchObject({ id: 42, bpm: 124.5 });
    s.ctl.setBpm(0, 9999); // clamps to 500
    expect(s.bpm()).toBe(500);
  });

  it('bpm_lock persists the locked flag', () => {
    s.bus.set(s.g, DeckKeys.bpmLock, 1);
    expect(s.persisted.at(-1)).toMatchObject({ id: 42, locked: true });
  });

  it('edits include the current lock state', () => {
    s.bus.set(s.g, DeckKeys.bpmLock, 1);
    s.persisted.length = 0;
    s.bus.set(s.g, DeckKeys.beatsSetDouble, 1);
    expect(s.persisted.at(-1)).toMatchObject({ bpm: 176, locked: true });
  });

  it('does not persist when no library track is loaded on the deck', () => {
    setDeckTrack(0, { libraryId: null });
    s.persisted.length = 0;
    s.bus.set(s.g, DeckKeys.beatsSetDouble, 1);
    expect(s.bpm()).toBe(176); // live deck still updates
    expect(s.persisted).toHaveLength(0); // but nothing to persist to
  });
});

describe('TapTempo + grid editing', () => {
  it('tap tempo averages intervals and restarts after a pause', () => {
    const t = new TapTempo();
    expect(t.tap(0)).toBe(0);
    expect(t.tap(500)).toBeCloseTo(120);
    expect(t.tap(1000)).toBeCloseTo(120);
    expect(t.tap(1480)).toBeCloseTo(60000 / (1480 / 3));
    expect(t.tap(10000)).toBe(0); // long pause: new series
    expect(t.tap(10400)).toBeCloseTo(150);
  });

  it('grid math: snap to position / phase', () => {
    expect(grid.toPosition(25000, 22050)).toBe(2950);
    expect(grid.phaseAt(22050 * 3 + 11025, 0, 22050)).toBeCloseTo(0.5);
    const fb = grid.toPhase(50000, 22050, 0.25);
    expect(grid.phaseAt(50000, fb, 22050)).toBeCloseTo(0.25);
  });

  function deckSetup() {
    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const saved: Array<{ bpm: number; fb?: number }> = [];
    let clock = 0;
    new BpmControl({ bus, numDecks: 2, persist: (_id, bpm, _l, fb) => saved.push({ bpm, fb }), now: () => clock });
    const g = deckGroup(1);
    bus.set(g, DeckKeys.fileBpm, 120);
    bus.set(g, DeckKeys.trackSampleRate, 44100);
    bus.set(g, DeckKeys.trackSamples, 44100 * 60);
    bus.set(g, DeckKeys.firstBeatFrame, 1000);
    setDeckTrack(0, { libraryId: 7 });
    return { bus, g, saved, setClock: (t: number) => (clock = t) };
  }

  it('bpm_tap sets + persists the tapped tempo', () => {
    const s = deckSetup();
    for (const t of [0, 400, 800, 1200]) {
      s.setClock(t);
      s.bus.set(s.g, DeckKeys.bpmTap, 1);
    }
    expect(s.bus.get(s.g, DeckKeys.fileBpm)).toBe(150);
    expect(s.saved.at(-1)?.bpm).toBe(150);
  });

  it('translate later/earlier moves the grid 10ms and persists the phase', () => {
    const s = deckSetup();
    s.bus.set(s.g, DeckKeys.beatsTranslateLater, 1);
    expect(s.bus.get(s.g, DeckKeys.firstBeatFrame)).toBe(1441);
    expect(s.saved.at(-1)?.fb).toBe(1441);
    s.bus.set(s.g, DeckKeys.beatsTranslateEarlier, 1);
    s.bus.set(s.g, DeckKeys.beatsTranslateEarlier, 1);
    expect(s.bus.get(s.g, DeckKeys.firstBeatFrame)).toBe(559);
  });

  it('translate half shifts by half a beat; curpos puts a beat under the playhead; undo restores', () => {
    const s = deckSetup();
    s.bus.set(s.g, DeckKeys.beatsTranslateHalf, 1);
    expect(s.bus.get(s.g, DeckKeys.firstBeatFrame)).toBe(1000 + 11025);
    s.bus.set(s.g, DeckKeys.playPosition, 100000 / (44100 * 60));
    s.bus.set(s.g, DeckKeys.beatsTranslateCurpos, 1);
    expect(grid.phaseAt(100000, s.bus.get(s.g, DeckKeys.firstBeatFrame), 22050)).toBeCloseTo(0, 5);
    s.bus.set(s.g, DeckKeys.beatsUndoAdjustment, 1);
    s.bus.set(s.g, DeckKeys.beatsUndoAdjustment, 1);
    expect(s.bus.get(s.g, DeckKeys.firstBeatFrame)).toBe(1000);
  });
});
