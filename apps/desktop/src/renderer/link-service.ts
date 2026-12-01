/**
 * Ableton Link in the renderer. The Link peer lives in the main process (UDP); this side
 * mirrors its session state and:
 *  - feeds the sync engine an external clock, so SYNC'd decks follow the Link tempo and
 *    bar phase (quantum 4) by the frame actually being HEARD (output latency included);
 *  - when a deck is the explicit sync LEADER, pushes that deck's tempo to the session, so
 *    MochaMix can lead Live, Bitwig, Traktor, phones, etc.
 * The beat is computed locally from the timeline + clock mapping (both processes share
 * the epoch-based performance clock), so no per-frame IPC is needed.
 */

import { deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';
import type { Engine } from '@dj/audio-engine';
import type { LinkState } from '../shared/ipc.js';

export const LINK_QUANTUM = 4;
const KEY = 'dj-link';

/** Session beat at epoch-µs time `nowMicros`. Pure. */
export function linkBeatAt(s: LinkState, nowMicros: number): number {
  const ghost = nowMicros + s.intercept;
  return s.beatOrigin + (ghost - s.timeOrigin) / s.microsPerBeat;
}

export class LinkService {
  state: LinkState | null = null;
  private off: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastPushed = 0;
  private listeners = new Set<() => void>();

  constructor(
    private readonly bus: ControlBus,
    private readonly engine: Engine,
    private readonly numDecks: number,
  ) {
    try {
      if (localStorage.getItem(KEY) === '1') void this.enable(true);
    } catch {
      /* ignore */
    }
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private set(s: LinkState): void {
    this.state = s;
    for (const l of this.listeners) l();
  }

  get enabled(): boolean {
    return !!this.state?.enabled;
  }

  /** The session beat right now (decks are compared by the frame being heard now). */
  beat(): number {
    const s = this.state;
    if (!s) return 0;
    return linkBeatAt(s, (performance.timeOrigin + performance.now()) * 1000);
  }

  async enable(on: boolean): Promise<void> {
    try {
      localStorage.setItem(KEY, on ? '1' : '0');
    } catch {
      /* ignore */
    }
    if (!on) {
      this.off?.();
      this.off = null;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.engine.setExternalSyncClock(null);
      this.set(await window.dj.linkEnable(false));
      return;
    }
    // a new session starts at the playing deck's tempo
    let bpm = 120;
    for (let d = 0; d < this.numDecks; d++) {
      const g = deckGroup(d + 1);
      if (this.bus.get(g, DeckKeys.play) > 0.5 && this.bus.get(g, DeckKeys.bpm) > 0) bpm = this.bus.get(g, DeckKeys.bpm);
    }
    this.set(await window.dj.linkEnable(true, bpm));
    this.off ??= window.dj.onLinkState((s) => this.set(s));
    this.engine.setExternalSyncClock(() => (this.state?.enabled ? { bpm: this.state.bpm, beat: this.beat(), quantum: LINK_QUANTUM } : null));
    this.timer ??= setInterval(() => this.tick(), 100);
  }

  private tick(): void {
    if (!this.state?.enabled) return;
    for (let d = 0; d < this.numDecks; d++) {
      const g = deckGroup(d + 1);
      if (this.bus.get(g, DeckKeys.syncLeader) <= 0.5) continue;
      const bpm = this.bus.get(g, DeckKeys.bpm);
      if (bpm > 0 && Math.abs(bpm - this.state.bpm) > 0.01 && performance.now() - this.lastPushed > 150) {
        this.lastPushed = performance.now();
        void window.dj.linkSetTempo(bpm);
      }
      return;
    }
  }

  dispose(): void {
    this.off?.();
    if (this.timer) clearInterval(this.timer);
  }
}
