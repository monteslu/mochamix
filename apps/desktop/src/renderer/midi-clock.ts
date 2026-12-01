/**
 * MIDI clock out: send 24-ppqn MIDI Timing Clock (0xF8) at the master tempo to a chosen MIDI
 * output, with Start (0xFA) / Stop (0xFC) when the music starts/stops, so drum machines,
 * synths, lighting desks and DAWs follow MochaMix. Ticks are timestamp-scheduled ~120 ms
 * ahead through MIDIOutput.send(data, time), so UI-thread hiccups do not jitter the clock.
 * The tick grid is phase-aligned to the leading deck's beats when it starts.
 */

import { deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';

export const PPQN = 24;

/** Pure tick scheduler: returns the timestamps (ms) of ticks in [from, to). */
export class TickScheduler {
  private next = 0;
  private interval = 0;

  /** Start the grid with tick 0 at `t0` (ms). */
  reset(t0: number, bpm: number): void {
    this.next = t0;
    this.setBpm(bpm);
  }

  /** Change tempo without a phase jump (the next tick keeps its time). */
  setBpm(bpm: number): void {
    this.interval = bpm > 0 ? 60000 / bpm / PPQN : 0;
  }

  ticksUntil(to: number): number[] {
    const out: number[] = [];
    if (!(this.interval > 0)) return out;
    while (this.next < to) {
      out.push(this.next);
      this.next += this.interval;
    }
    return out;
  }
}

export interface MidiClockDeps {
  bus: ControlBus;
  numDecks: number;
  /** The output to clock (null = off). */
  output: () => MIDIOutput | null;
}

export class MidiClock {
  private readonly sched = new TickScheduler();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastBpm = 0;

  constructor(private readonly deps: MidiClockDeps) {}

  /** The playing deck with the highest volume (the one the room hears). */
  private leader(): number | null {
    let best: number | null = null;
    let vol = -1;
    for (let d = 0; d < this.deps.numDecks; d++) {
      const g = deckGroup(d + 1);
      if (this.deps.bus.get(g, DeckKeys.play) <= 0.5) continue;
      const v = this.deps.bus.get(g, DeckKeys.volume);
      if (v > vol) {
        vol = v;
        best = d;
      }
    }
    return best;
  }

  enable(on: boolean): void {
    if (on && !this.timer) this.timer = setInterval(() => this.tick(), 25);
    if (!on && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      if (this.running) this.deps.output()?.send([0xfc]);
      this.running = false;
    }
  }

  private tick(): void {
    const out = this.deps.output();
    if (!out) return;
    const d = this.leader();
    const now = performance.now();
    if (d == null) {
      if (this.running) {
        out.send([0xfc]);
        this.running = false;
      }
      return;
    }
    const g = deckGroup(d + 1);
    const bpm = this.deps.bus.get(g, DeckKeys.bpm) || this.deps.bus.get(g, DeckKeys.fileBpm);
    if (!(bpm > 0)) return;
    if (!this.running) {
      // start on the leader's next beat so the downstream gear is in phase
      const frames = this.deps.bus.get(g, DeckKeys.trackSamples);
      const dur = this.deps.bus.get(g, DeckKeys.duration);
      let t0 = now + 20;
      if (frames > 0 && dur > 0) {
        const sr = frames / dur;
        const beat = (60 / (this.deps.bus.get(g, DeckKeys.fileBpm) || bpm)) * sr;
        const fb = Math.max(0, this.deps.bus.get(g, DeckKeys.firstBeatFrame));
        const pos = this.deps.bus.get(g, DeckKeys.playPosition) * frames;
        const toNext = beat - ((((pos - fb) % beat) + beat) % beat);
        const rate = this.deps.bus.get(g, DeckKeys.rateRatio) || 1;
        t0 = now + ((toNext / sr) * 1000) / rate;
      }
      this.sched.reset(t0, bpm);
      out.send([0xfa], t0);
      this.running = true;
      this.lastBpm = bpm;
    } else if (Math.abs(bpm - this.lastBpm) > 0.001) {
      this.sched.setBpm(bpm);
      this.lastBpm = bpm;
    }
    for (const t of this.sched.ticksUntil(now + 120)) out.send([0xf8], t);
  }

  dispose(): void {
    this.enable(false);
  }
}
