/**
 * Auto DJ (Mixxx's, plus beat-aware transitions): plays a queue of library tracks hands-free.
 * The playing deck is the "out" deck; the next queued track is pre-loaded on the other deck.
 * At the transition point the incoming deck is beat-synced to the outgoing one, started on a
 * bar line, the crossfader rides across over `transition_time` seconds with a bass swap at
 * the midpoint, then the old deck stops and the next track is loaded into it.
 *
 * Modes (Mixxx names):
 *   0 full track: fade during the last `transition_time` seconds
 *   1 fade at outro: start fading at the track's outro start marker (else as 0)
 *   2 skip silence: like 0, but measured from the outro END marker (the last audible sound),
 *     and the incoming track starts at its intro start (first sound)
 * A negative transition time is a pause between tracks, no overlap.
 */

import { AUTODJ, AutoDjKeys, MASTER, MasterKeys, MarkerKeys, deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';

export interface AutoDjDeps {
  bus: ControlBus;
  /** Load library track `id` onto deck `d` (resolves when it is on the deck). */
  load: (d: number, id: number) => Promise<void>;
  /** Persist the queue. */
  save: (queue: number[]) => void;
  now?: () => number;
}

/** When (seconds into the outgoing track) to start the transition. Pure. */
export function transitionStartSec(
  mode: number,
  durationSec: number,
  transitionSec: number,
  markers: { outroStartSec?: number; outroEndSec?: number },
): number {
  const t = Math.max(0, transitionSec);
  if (mode === 1 && markers.outroStartSec != null && markers.outroStartSec > 0) return markers.outroStartSec;
  const end = mode === 2 && markers.outroEndSec != null && markers.outroEndSec > 0 ? markers.outroEndSec : durationSec;
  return Math.max(0, end - t);
}

export class AutoDj {
  queue: number[] = [];
  private readonly offs: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Deck currently feeding the master (0-based). */
  private outDeck = 0;
  private busy = false;
  private preloaded: number | null = null;
  private listeners = new Set<() => void>();

  constructor(private readonly deps: AutoDjDeps) {
    const { bus } = deps;
    const pulse = (key: string, fn: () => void) =>
      this.offs.push(
        bus.connect(AUTODJ, key, (v) => {
          if (v > 0.5) {
            fn();
            bus.set(AUTODJ, key, 0);
          }
        }),
      );
    this.offs.push(bus.connect(AUTODJ, AutoDjKeys.enabled, (v) => (v > 0.5 ? void this.start() : this.stop())));
    pulse(AutoDjKeys.fadeNow, () => void this.transition());
    pulse(AutoDjKeys.skipNext, () => {
      this.queue.shift();
      this.preloaded = null;
      this.changed();
      if (this.isEnabled()) void this.preload();
    });
    pulse(AutoDjKeys.shufflePlaylist, () => this.shuffle());
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private changed(): void {
    this.deps.save(this.queue);
    for (const l of this.listeners) l();
  }

  setQueue(ids: number[]): void {
    this.queue = [...ids];
    this.preloaded = null;
    this.changed();
  }
  add(ids: number[]): void {
    this.queue.push(...ids);
    this.changed();
    if (this.isEnabled() && this.preloaded == null) void this.preload();
  }
  remove(index: number): void {
    this.queue.splice(index, 1);
    if (index === 0) this.preloaded = null;
    this.changed();
  }
  shuffle(): void {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j]!, this.queue[i]!];
    }
    this.preloaded = null;
    this.changed();
  }

  private isEnabled(): boolean {
    return this.deps.bus.get(AUTODJ, AutoDjKeys.enabled) > 0.5;
  }
  private g(d: number): string {
    return deckGroup(d + 1);
  }
  private inDeck(): number {
    return this.outDeck === 0 ? 1 : 0;
  }

  private async start(): Promise<void> {
    const bus = this.deps.bus;
    // Continue from a playing deck if there is one; else start the first queued track.
    if (bus.get(this.g(1), DeckKeys.play) > 0.5 && bus.get(this.g(0), DeckKeys.play) <= 0.5) this.outDeck = 1;
    else this.outDeck = 0;
    if (bus.get(this.g(this.outDeck), DeckKeys.play) <= 0.5) {
      const first = this.queue.shift();
      if (first == null) {
        bus.set(AUTODJ, AutoDjKeys.enabled, 0);
        return;
      }
      this.changed();
      await this.deps.load(this.outDeck, first);
      bus.set(MASTER, MasterKeys.crossfader, this.outDeck === 0 ? -1 : 1);
      bus.set(this.g(this.outDeck), DeckKeys.play, 1);
    }
    await this.preload();
    this.timer ??= setInterval(() => this.tick(), 100);
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async preload(): Promise<void> {
    const next = this.queue[0];
    if (next == null || this.preloaded === next) return;
    const d = this.inDeck();
    if (this.deps.bus.get(this.g(d), DeckKeys.play) > 0.5) return;
    this.preloaded = next;
    await this.deps.load(d, next);
  }

  private tick(): void {
    if (this.busy || !this.isEnabled()) return;
    const bus = this.deps.bus;
    const og = this.g(this.outDeck);
    const dur = bus.get(og, DeckKeys.duration);
    if (!(dur > 0)) return;
    const pos = bus.get(og, DeckKeys.playPosition) * dur;
    const frames = bus.get(og, DeckKeys.trackSamples);
    const toSec = (f: number) => (f >= 0 && frames > 0 ? (f / frames) * dur : undefined);
    const at = transitionStartSec(
      Math.round(bus.get(AUTODJ, AutoDjKeys.mode)),
      dur,
      bus.get(AUTODJ, AutoDjKeys.transition),
      { outroStartSec: toSec(bus.get(og, MarkerKeys.outroStartPosition)), outroEndSec: toSec(bus.get(og, MarkerKeys.outroEndPosition)) },
    );
    const stopped = bus.get(og, DeckKeys.play) <= 0.5;
    if (pos >= at || stopped) void this.transition();
  }

  /** Run one transition from the out deck to the in deck (queue head). */
  async transition(): Promise<void> {
    if (this.busy) return;
    const next = this.queue[0];
    const bus = this.deps.bus;
    if (next == null) {
      bus.set(AUTODJ, AutoDjKeys.enabled, 0);
      return;
    }
    this.busy = true;
    try {
      const a = this.outDeck;
      const b = this.inDeck();
      const ag = this.g(a);
      const bg = this.g(b);
      if (this.preloaded !== next) {
        this.preloaded = next;
        await this.deps.load(b, next);
      }
      this.queue.shift();
      this.preloaded = null;
      this.changed();
      const secs = bus.get(AUTODJ, AutoDjKeys.transition);
      const mode = Math.round(bus.get(AUTODJ, AutoDjKeys.mode));
      // Skip silence: start the incoming track at its first sound.
      const intro = bus.get(bg, MarkerKeys.introStartPosition);
      const bFrames = bus.get(bg, DeckKeys.trackSamples);
      if (mode === 2 && intro > 0 && bFrames > 0) bus.set(bg, DeckKeys.playPosition, intro / bFrames);
      if (secs < 0) {
        // a pause between tracks: no overlap
        bus.set(ag, DeckKeys.play, 0);
        await sleep(-secs * 1000);
        bus.set(MASTER, MasterKeys.crossfader, b === 0 ? -1 : 1);
        bus.set(bg, DeckKeys.play, 1);
      } else {
        // Beat-sync the incoming deck to the outgoing one when the tempos are close.
        const ab = bus.get(ag, DeckKeys.bpm) || bus.get(ag, DeckKeys.fileBpm);
        const bb = bus.get(bg, DeckKeys.fileBpm);
        if (ab > 0 && bb > 0 && Math.abs(ab / bb - 1) < 0.1) bus.set(bg, DeckKeys.beatsync, 1);
        await this.waitForBar(a);
        bus.set(bg, DeckKeys.eqLow, 0); // incoming bass out until the swap
        bus.set(bg, DeckKeys.play, 1);
        const from = a === 0 ? -1 : 1;
        const ms = Math.max(500, secs * 1000);
        const t0 = (this.deps.now ?? (() => performance.now()))();
        let swapped = false;
        for (;;) {
          const x = Math.min(1, ((this.deps.now ?? (() => performance.now()))() - t0) / ms);
          bus.set(MASTER, MasterKeys.crossfader, from + (-from - from) * x);
          if (!swapped && x >= 0.5) {
            bus.set(ag, DeckKeys.eqLow, 0); // the bass swap
            bus.set(bg, DeckKeys.eqLow, 1);
            swapped = true;
          }
          if (x >= 1) break;
          await sleep(30);
        }
        bus.set(ag, DeckKeys.play, 0);
        bus.set(ag, DeckKeys.eqLow, 1);
      }
      this.outDeck = b;
      if (this.isEnabled()) await this.preload();
    } finally {
      this.busy = false;
    }
  }

  /** Resolve on the out deck's next bar line (phrase-friendly start), max ~one bar. */
  private async waitForBar(d: number): Promise<void> {
    const bus = this.deps.bus;
    const g = this.g(d);
    const bpm = bus.get(g, DeckKeys.bpm) || bus.get(g, DeckKeys.fileBpm);
    const frames = bus.get(g, DeckKeys.trackSamples);
    const dur = bus.get(g, DeckKeys.duration);
    if (!(bpm > 0) || !(frames > 0) || !(dur > 0)) return;
    const sr = frames / dur;
    const bar = (60 / bpm) * 4 * sr;
    const fb = Math.max(0, bus.get(g, DeckKeys.firstBeatFrame));
    const pos = bus.get(g, DeckKeys.playPosition) * frames;
    const toNext = bar - ((((pos - fb) % bar) + bar) % bar);
    const rate = bus.get(g, DeckKeys.rateRatio) || 1;
    await sleep(Math.min(((toNext / sr) * 1000) / rate, 4000));
  }

  dispose(): void {
    this.stop();
    for (const off of this.offs) off();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
