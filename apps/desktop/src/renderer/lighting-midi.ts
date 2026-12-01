/**
 * MIDI for light (Mixxx's "MIDI for light"): beat-synced cues for lighting software and
 * MIDI-to-DMX boxes. On the deck the room hears (playing, loudest):
 *   note 36 (C1) on every beat, note 37 on every downbeat (bar start),
 *   note 38 on every 8-bar phrase start,  CC 1 = master level (0-127, ~20 Hz)
 * all on MIDI channel 16, so they never collide with a controller's own channel.
 */

import { deck as deckGroup, DeckKeys, MASTER, MasterKeys, type ControlBus } from '@dj/control-bus';

export const LIGHT_CH = 15; // channel 16 (0-based)
export const NOTE_BEAT = 36;
export const NOTE_BAR = 37;
export const NOTE_PHRASE = 38;

/** Which notes a beat index fires (0-based beat counted from the grid start). Pure. */
export function lightNotesForBeat(beatIndex: number): number[] {
  const notes = [NOTE_BEAT];
  if (beatIndex % 4 === 0) notes.push(NOTE_BAR);
  if (beatIndex % 32 === 0) notes.push(NOTE_PHRASE);
  return notes;
}

export class LightingMidi {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastBeat = new Map<number, number>();
  private lastLevel = -1;

  constructor(
    private readonly bus: ControlBus,
    private readonly numDecks: number,
    private readonly output: () => MIDIOutput | null,
  ) {}

  enable(on: boolean): void {
    if (on && !this.timer) this.timer = setInterval(() => this.tick(), 10);
    if (!on && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tick(): void {
    const out = this.output();
    if (!out) return;
    let d = -1;
    let vol = -1;
    for (let i = 0; i < this.numDecks; i++) {
      const g = deckGroup(i + 1);
      const v = this.bus.get(g, DeckKeys.volume);
      if (this.bus.get(g, DeckKeys.play) > 0.5 && v > vol) {
        vol = v;
        d = i;
      }
    }
    if (d >= 0) {
      const g = deckGroup(d + 1);
      const bpm = this.bus.get(g, DeckKeys.fileBpm);
      const frames = this.bus.get(g, DeckKeys.trackSamples);
      const dur = this.bus.get(g, DeckKeys.duration);
      if (bpm > 0 && frames > 0 && dur > 0) {
        const beat = (60 / bpm) * (frames / dur);
        const fb = Math.max(0, this.bus.get(g, DeckKeys.firstBeatFrame));
        const idx = Math.floor((this.bus.get(g, DeckKeys.playPosition) * frames - fb) / beat);
        if (idx >= 0 && idx !== this.lastBeat.get(d)) {
          this.lastBeat.set(d, idx);
          for (const n of lightNotesForBeat(idx)) {
            out.send([0x90 | LIGHT_CH, n, 127]);
            out.send([0x80 | LIGHT_CH, n, 0], performance.now() + 60);
          }
        }
      }
    }
    const lvl = Math.round(Math.min(1, this.bus.get(MASTER, MasterKeys.vuMeter)) * 127);
    if (Math.abs(lvl - this.lastLevel) >= 2) {
      this.lastLevel = lvl;
      out.send([0xb0 | LIGHT_CH, 1, lvl]);
    }
  }

  dispose(): void {
    this.enable(false);
  }
}
