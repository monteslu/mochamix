/**
 * BpmControl: user edits to a deck's tempo + beatgrid (Mixxx BpmControl), persisted to the
 * library row. BPM: double / halve / exact set / lock / tap tempo. Grid phase: translate
 * earlier/later (10 ms), by half a beat, to the current play position, or into alignment
 * with the other deck; plus undo of the last adjustments. Every edit saves
 * {bpm, firstBeatFrame, lock} for the loaded library track.
 */

import { deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';
import { getDeckTrack } from './deck-state.js';
import { otherDeck } from './deck-utils.js';

export interface BpmControlDeps {
  bus: ControlBus;
  numDecks: number;
  /** Persist tempo/grid (and lock) to the library row. */
  persist: (libraryId: number, bpm: number, locked: boolean, firstBeatFrame?: number) => void;
  /** Clock for tap tempo (ms). */
  now?: () => number;
}

/** Tap tempo: average interval of recent taps; a pause > 2s starts over. Pure. */
export class TapTempo {
  private taps: number[] = [];
  constructor(
    private readonly maxTaps = 8,
    private readonly resetMs = 2000,
  ) {}
  /** Register a tap at time `t` (ms). Returns the BPM once 2+ taps, else 0. */
  tap(t: number): number {
    const last = this.taps[this.taps.length - 1];
    if (last !== undefined && t - last > this.resetMs) this.taps = [];
    this.taps.push(t);
    if (this.taps.length > this.maxTaps) this.taps.shift();
    if (this.taps.length < 2) return 0;
    const span = this.taps[this.taps.length - 1]! - this.taps[0]!;
    return (60000 * (this.taps.length - 1)) / span;
  }
}

/** Grid phase math (pure, testable). Frames are source frames. */
export const grid = {
  /** First beat moved so `pos` lands exactly on a beat (kept within one beat of 0). */
  toPosition(pos: number, beatLen: number): number {
    return ((pos % beatLen) + beatLen) % beatLen;
  },
  /** First beat moved so this deck's beat phase at `pos` equals `phase` (0..1). */
  toPhase(pos: number, beatLen: number, phase: number): number {
    return (((pos - phase * beatLen) % beatLen) + beatLen) % beatLen;
  },
  /** Beat phase 0..1 at `pos`. */
  phaseAt(pos: number, firstBeat: number, beatLen: number): number {
    return ((((pos - firstBeat) / beatLen) % 1) + 1) % 1;
  },
};

interface Snapshot {
  bpm: number;
  firstBeat: number;
}

export class BpmControl {
  private readonly offs: Array<() => void> = [];
  private readonly taps: TapTempo[];
  private readonly undo: Snapshot[][];

  constructor(private readonly deps: BpmControlDeps) {
    this.taps = Array.from({ length: deps.numDecks }, () => new TapTempo());
    this.undo = Array.from({ length: deps.numDecks }, () => []);
    const now = deps.now ?? (() => performance.now());
    for (let d = 0; d < deps.numDecks; d++) {
      const g = deckGroup(d + 1);
      this.pulse(g, DeckKeys.beatsSetDouble, () => this.scale(d, 2));
      this.pulse(g, DeckKeys.beatsSetHalve, () => this.scale(d, 0.5));
      this.pulse(g, DeckKeys.bpmTap, () => {
        const bpm = this.taps[d]!.tap(now());
        if (bpm > 0) this.setBpm(d, Math.round(bpm * 100) / 100);
      });
      this.pulse(g, DeckKeys.beatsTranslateEarlier, () => this.translate(d, -0.01 * this.sr(d)));
      this.pulse(g, DeckKeys.beatsTranslateLater, () => this.translate(d, 0.01 * this.sr(d)));
      this.pulse(g, DeckKeys.beatsTranslateHalf, () => this.translate(d, this.beatLen(d) / 2));
      this.pulse(g, DeckKeys.beatsTranslateCurpos, () => {
        const bl = this.beatLen(d);
        if (bl > 0) this.setFirstBeat(d, grid.toPosition(this.pos(d), bl));
      });
      this.pulse(g, DeckKeys.beatsTranslateMatchAlignment, () => this.matchAlignment(d));
      this.pulse(g, DeckKeys.beatsUndoAdjustment, () => this.undoLast(d));
      // A new track: its grid history starts fresh.
      this.offs.push(deps.bus.connect(g, DeckKeys.trackSamples, () => this.resetUndo(d)));
      // bpm_lock is a latch the user toggles; persist it when it changes.
      this.offs.push(deps.bus.connect(g, DeckKeys.bpmLock, (v) => { if (!deps.bus.get(g, DeckKeys.loading)) this.persistDeck(d, v > 0.5); }));
    }
  }

  /** Multiply the deck's BPM by `factor` (2 = double, 0.5 = halve) and persist. */
  scale(deckIndex: number, factor: number): void {
    const g = deckGroup(deckIndex + 1);
    const cur = this.deps.bus.get(g, DeckKeys.fileBpm);
    if (cur > 0) this.setBpm(deckIndex, cur * factor);
  }

  /** Set the deck's BPM to an exact value (clamped sane) and persist. */
  setBpm(deckIndex: number, bpm: number): void {
    if (!(bpm > 0) || !Number.isFinite(bpm)) return;
    const clamped = Math.max(1, Math.min(500, bpm));
    const g = deckGroup(deckIndex + 1);
    this.remember(deckIndex);
    this.deps.bus.set(g, DeckKeys.fileBpm, clamped);
    this.persistDeck(deckIndex, this.deps.bus.get(g, DeckKeys.bpmLock) > 0.5);
  }

  private g(d: number): string {
    return deckGroup(d + 1);
  }
  private sr(d: number): number {
    return this.deps.bus.get(this.g(d), DeckKeys.trackSampleRate) || 44100;
  }
  private beatLen(d: number): number {
    const bpm = this.deps.bus.get(this.g(d), DeckKeys.fileBpm);
    return bpm > 0 ? (60 / bpm) * this.sr(d) : 0;
  }
  private pos(d: number): number {
    const b = this.deps.bus;
    return b.get(this.g(d), DeckKeys.playPosition) * b.get(this.g(d), DeckKeys.trackSamples);
  }
  private firstBeat(d: number): number {
    return Math.max(0, this.deps.bus.get(this.g(d), DeckKeys.firstBeatFrame));
  }

  private translate(d: number, frames: number): void {
    const bl = this.beatLen(d);
    if (bl <= 0) return;
    // keep the stored phase within [0, beatLen) so it never goes negative
    this.setFirstBeat(d, (((this.firstBeat(d) + frames) % bl) + bl) % bl);
  }

  private matchAlignment(d: number): void {
    const other = otherDeck(this.deps.bus, d);
    const bl = this.beatLen(d);
    const obl = this.beatLen(other);
    if (bl <= 0 || obl <= 0 || other >= this.deps.numDecks) return;
    const phase = grid.phaseAt(this.pos(other), this.firstBeat(other), obl);
    this.setFirstBeat(d, grid.toPhase(this.pos(d), bl, phase));
  }

  private setFirstBeat(d: number, frame: number): void {
    this.remember(d);
    this.deps.bus.set(this.g(d), DeckKeys.firstBeatFrame, frame);
    this.persistDeck(d, this.deps.bus.get(this.g(d), DeckKeys.bpmLock) > 0.5);
  }

  private remember(d: number): void {
    const stack = this.undo[d]!;
    stack.push({ bpm: this.deps.bus.get(this.g(d), DeckKeys.fileBpm), firstBeat: this.deps.bus.get(this.g(d), DeckKeys.firstBeatFrame) });
    if (stack.length > 32) stack.shift();
  }

  private undoLast(d: number): void {
    const s = this.undo[d]!.pop();
    if (!s) return;
    this.deps.bus.set(this.g(d), DeckKeys.fileBpm, s.bpm);
    this.deps.bus.set(this.g(d), DeckKeys.firstBeatFrame, s.firstBeat);
    this.persistDeck(d, this.deps.bus.get(this.g(d), DeckKeys.bpmLock) > 0.5);
  }

  /** Forget undo history (a new track loaded). */
  resetUndo(d: number): void {
    this.undo[d] = [];
  }

  private persistDeck(deckIndex: number, locked: boolean): void {
    const g = deckGroup(deckIndex + 1);
    const id = getDeckTrack(deckIndex).libraryId;
    if (id == null) return; // not a library track (raw drop): nothing to persist to
    const fb = this.deps.bus.get(g, DeckKeys.firstBeatFrame);
    this.deps.persist(id, this.deps.bus.get(g, DeckKeys.fileBpm), locked, fb >= 0 ? fb : undefined);
  }

  /** Momentary control: fire on a nonzero value, then reset to 0 so it re-triggers. */
  private pulse(g: string, key: string, fn: () => void): void {
    this.offs.push(
      this.deps.bus.connect(g, key, (v) => {
        if (v > 0.5) {
          fn();
          this.deps.bus.set(g, key, 0);
        }
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
  }
}
