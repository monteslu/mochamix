/**
 * SyncController — wires beat sync to the control bus + engine (the runtime
 * counterpart to the pure SyncEngine math). Responsibilities:
 *
 *  1. Publish each deck's live beat distance every tick (from grid + position).
 *  2. On SYNC enable: pick a leader, match the follower's tempo (half/double), and
 *     INSTANTLY phase-snap the follower so its beats land on the leader's grid
 *     (seek), then hold phase with continuous rate nudges.
 *  3. On SYNC disable: release the follower's rate override.
 *
 * Runs main-thread as a bus subscriber + periodic tick(). Two+ decks. It drives
 * the same rateRatioOverride the SmartFader uses (one rate authority).
 */

import {
  deck as deckGroup,
  DeckKeys,
  type ControlBus,
} from '@dj/control-bus';
import { makeGrid, beatDistance, alignedFrame, type Grid } from './beatgrid.js';

export interface SyncDeps {
  bus: ControlBus;
  numDecks: number;
  sampleRate: number;
  /** Set a deck's (0-based) rate ratio (1.0 == file tempo); 0 clears the override. */
  setRateRatio: (deckIndex: number, ratio: number) => void;
  /** Current play position in frames for a deck. */
  positionFrames: (deckIndex: number) => number;
  /** Total frames of the loaded track for a deck. */
  trackFrames: (deckIndex: number) => number;
  /** Seek a deck to an absolute frame (for the instant phase snap). */
  seekFrames: (deckIndex: number, frame: number) => void;
  /** The frame being HEARD now (external-clock phase); defaults to positionFrames. */
  audibleFrames?: (deckIndex: number) => number;
  /** Shift a deck by a delta from its live position (defaults to an absolute seek). */
  seekBy?: (deckIndex: number, delta: number) => void;
}

/**
 * An external tempo/phase source (Ableton Link). `beat` is the session beat NOW; decks
 * are compared by the frame being heard now (SyncDeps.audibleFrames), so output latency
 * is already accounted for. `quantum` is the bar length in beats.
 */
export interface ExternalClock {
  bpm: number;
  beat: number;
  quantum: number;
}

/**
 * Where a follower should be so its beat index matches the external clock's phase
 * within the bar: the nearest frame whose (beat index mod quantum) equals the clock's
 * (beat mod quantum). Pure.
 */
export function externalAlignedFrame(grid: Grid, frame: number, clockBeat: number, quantum: number): number {
  const q = Math.max(1, quantum);
  const idx = (frame - grid.firstBeatFrame) / grid.framesPerBeat;
  const want = ((clockBeat % q) + q) % q;
  const have = ((idx % q) + q) % q;
  let d = want - have;
  if (d > q / 2) d -= q;
  if (d < -q / 2) d += q;
  let target = grid.firstBeatFrame + (idx + d) * grid.framesPerBeat;
  while (target < 0) target += q * grid.framesPerBeat;
  return target;
}

export class SyncController {
  private readonly offs: Array<() => void> = [];
  private external: (() => ExternalClock | null) | null = null;
  /** When each deck was last phase-aligned (a relative seek is in flight until the engine
   * applies it and republishes the position; aligning again before that would stack). */
  private alignedAt: number[] = [];
  private playTimers: Array<ReturnType<typeof setTimeout> | undefined> = [];
  private readonly now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  /**
   * Follow an external clock (Ableton Link): while it returns a clock and no deck is an
   * explicit sync leader, SYNC'd decks lock to its tempo and bar phase.
   */
  setExternalClock(fn: (() => ExternalClock | null) | null): void {
    this.external = fn;
  }

  /** The external clock, when it is the leader right now. */
  private ext(): ExternalClock | null {
    const c = this.external?.();
    if (!c || !(c.bpm > 0)) return null;
    for (let d = 0; d < this.deps.numDecks; d++) {
      if (this.deps.bus.get(deckGroup(d + 1), DeckKeys.syncLeader) > 0.5) return null;
    }
    return c;
  }

  private heard(d: number): number {
    return this.deps.audibleFrames ? this.deps.audibleFrames(d) : this.deps.positionFrames(d);
  }

  /** Seek deck `d` onto the external clock's bar phase. */
  private alignToExternal(d: number, c: ExternalClock, force = false): void {
    if (!force && this.now() - (this.alignedAt[d] ?? -1e9) < 150) return;
    const g = this.grid(d);
    const total = this.deps.trackFrames(d);
    const fb = this.deps.bus.get(deckGroup(d + 1), DeckKeys.fileBpm);
    if (!g || total <= 0 || !(fb > 0)) return;
    // a deck locked at half/double tempo plays 1/f deck beats per clock beat
    const f = this.halfDoubleFactor(fb, c.bpm);
    const heard = this.heard(d);
    const delta = externalAlignedFrame(g, heard, c.beat / f, c.quantum / f) - heard;
    this.alignedAt[d] = this.now();
    if (this.deps.seekBy) this.deps.seekBy(d, delta);
    else this.deps.seekFrames(d, Math.max(0, Math.min(total - 1, this.deps.positionFrames(d) + delta)));
  }

  constructor(private readonly deps: SyncDeps) {
    const { bus, numDecks } = deps;
    for (let d = 0; d < numDecks; d++) {
      const g = deckGroup(d + 1);
      // toggling sync on a deck re-snaps immediately
      this.offs.push(bus.connect(g, DeckKeys.syncEnabled, () => this.onSyncToggle(d)));
      this.offs.push(bus.connect(g, DeckKeys.syncLeader, () => this.onSyncToggle(d)));
      // a synced deck starting to play locks onto the external clock's phase, once it is
      // actually sounding (~80 ms), so the heard-frame estimate is a real one
      this.offs.push(
        bus.connect(g, DeckKeys.play, (v) => {
          clearTimeout(this.playTimers[d]);
          if (v <= 0.5 || !this.external) return;
          this.playTimers[d] = setTimeout(() => {
            const c = bus.get(g, DeckKeys.play) > 0.5 && this.isFollower(d) ? this.ext() : null;
            if (c) this.alignToExternal(d, c, true);
          }, 80);
        }),
      );
      // beatsync: a momentary "sync now" (Mixxx) — match tempo + phase ONCE, no latch.
      // This is what most controller sync buttons send on a tap (the DJ2GO2 SyncButton
      // sends beatsync; only a long-press latches sync_enabled). Trigger on the >0.5
      // edge and self-reset so it re-fires.
      this.offs.push(
        bus.connect(g, DeckKeys.beatsync, (v) => {
          if (v > 0.5) {
            this.beatSync(d);
            bus.set(g, DeckKeys.beatsync, 0);
          }
        }),
      );
    }
  }

  /**
   * One-shot beat sync (Mixxx `beatsync`): match this deck's tempo to the other deck
   * and phase-align once, WITHOUT enabling follow-sync. Reuses the same leader pick +
   * tempo match as the latching path.
   */
  beatSync(deckIndex: number): void {
    const leaderIdx = this.pickLeader(deckIndex);
    if (leaderIdx < 0 || leaderIdx === deckIndex) return;
    const leaderBpm = this.deps.bus.get(deckGroup(leaderIdx + 1), DeckKeys.fileBpm);
    const followerBpm = this.deps.bus.get(deckGroup(deckIndex + 1), DeckKeys.fileBpm);
    if (followerBpm <= 0 || leaderBpm <= 0) return;
    const factor = this.halfDoubleFactor(followerBpm, leaderBpm);
    this.deps.setRateRatio(deckIndex, leaderBpm / (followerBpm * factor));
    // Phase-align once (seek), unlike the latching path which defers to the worklet.
    this.phaseAlign(deckIndex, leaderIdx);
  }

  private grid(deckIndex: number): Grid | null {
    const g = deckGroup(deckIndex + 1);
    const bpm = this.deps.bus.get(g, DeckKeys.fileBpm);
    const fbf = this.deps.bus.get(g, DeckKeys.firstBeatFrame);
    return makeGrid(bpm, fbf >= 0 ? fbf : 0, this.deps.sampleRate);
  }

  private isFollower(deckIndex: number): boolean {
    return this.deps.bus.get(deckGroup(deckIndex + 1), DeckKeys.syncEnabled) > 0.5;
  }

  /**
   * Pick the leader for a follower deck `forDeck`:
   *   1. an explicit sync_leader, else
   *   2. a PLAYING deck (not the follower) with a BPM — match a live track, else
   *   3. any OTHER deck with a BPM — so SYNC works even if the other deck is
   *      loaded but stopped (you sync its tempo, then hit play).
   * Returns -1 only when no other deck has a usable BPM.
   */
  private pickLeader(forDeck = -1): number {
    const { bus, numDecks } = this.deps;
    let playing = -1;
    let anyOther = -1;
    for (let d = 0; d < numDecks; d++) {
      const g = deckGroup(d + 1);
      if (bus.get(g, DeckKeys.syncLeader) > 0.5) return d;
      if (d === forDeck || bus.get(g, DeckKeys.fileBpm) <= 0) continue;
      if (playing < 0 && bus.get(g, DeckKeys.play) > 0.5) playing = d;
      if (anyOther < 0) anyOther = d;
    }
    return playing >= 0 ? playing : anyOther;
  }

  private halfDoubleFactor(followerBpm: number, leaderBpm: number): number {
    let best = 1;
    let bestDist = Infinity;
    for (const f of [1, 0.5, 2]) {
      const dist = Math.abs(followerBpm * f - leaderBpm);
      if (dist < bestDist) {
        bestDist = dist;
        best = f;
      }
    }
    return best;
  }

  /** When SYNC toggles on a deck: match tempo + instantly phase-snap. */
  private onSyncToggle(deckIndex: number): void {
    if (!this.isFollower(deckIndex)) {
      this.deps.setRateRatio(deckIndex, 0); // release override
      return;
    }
    const c = this.ext();
    if (c) {
      const fb = this.deps.bus.get(deckGroup(deckIndex + 1), DeckKeys.fileBpm);
      if (fb > 0) {
        this.deps.setRateRatio(deckIndex, c.bpm / (fb * this.halfDoubleFactor(fb, c.bpm)));
        this.alignToExternal(deckIndex, c);
      }
      return;
    }
    const leaderIdx = this.pickLeader(deckIndex);
    if (leaderIdx < 0 || leaderIdx === deckIndex) return;

    const fg = this.grid(deckIndex);
    const lg = this.grid(leaderIdx);

    const leaderBpm = this.deps.bus.get(deckGroup(leaderIdx + 1), DeckKeys.fileBpm);
    const followerBpm = this.deps.bus.get(deckGroup(deckIndex + 1), DeckKeys.fileBpm);
    if (followerBpm <= 0 || leaderBpm <= 0) return;
    const factor = this.halfDoubleFactor(followerBpm, leaderBpm);
    this.deps.setRateRatio(deckIndex, leaderBpm / (followerBpm * factor));

    // NOTE: the PHASE SNAP now happens in the AudioWorklet (engine.worklet
    // phaseSnap), using each deck's SAMPLE-ACCURATE position — not here. Doing it
    // from the renderer used a stale (~10ms-old) UI position + an async seek, so it
    // never landed precisely. The worklet snaps on the same syncEnabled 0→1 edge.
    // This method only matches TEMPO (the rate ratio set above).
    void fg;
    void lg;
  }

  /**
   * Instantly phase-align `followerIdx` to `leaderIdx` (seek the follower so its
   * beat lands on the leader's). Used by Smart Fader on activate. Returns true if
   * it could align (both grids valid).
   */
  phaseAlign(followerIdx: number, leaderIdx: number): boolean {
    const fg = this.grid(followerIdx);
    const lg = this.grid(leaderIdx);
    if (!fg || !lg) return false;
    const leaderPhase = beatDistance(lg, this.deps.positionFrames(leaderIdx));
    const followerFrame = this.deps.positionFrames(followerIdx);
    const target = alignedFrame(fg, followerFrame, leaderPhase);
    const total = this.deps.trackFrames(followerIdx);
    if (total <= 0) return false;
    this.deps.seekFrames(followerIdx, Math.max(0, Math.min(total - 1, target)));
    return true;
  }

  /** Periodic update: publish beat distances + hold follower phase. */
  tick(): void {
    const { bus, numDecks } = this.deps;
    // publish beat distance for all decks
    for (let d = 0; d < numDecks; d++) {
      const g = this.grid(d);
      if (g) {
        bus.set(deckGroup(d + 1), DeckKeys.beatDistance, beatDistance(g, this.deps.positionFrames(d)));
      }
    }

    const c = this.ext();
    for (let d = 0; d < numDecks; d++) {
      if (!this.isFollower(d)) continue;
      if (c) {
        this.followExternal(d, c);
        continue;
      }
      const leaderIdx = this.pickLeader(d);
      if (leaderIdx < 0 || leaderIdx === d) continue;
      const leaderBpm = bus.get(deckGroup(leaderIdx + 1), DeckKeys.fileBpm);
      const followerBpm = bus.get(deckGroup(d + 1), DeckKeys.fileBpm);
      if (followerBpm <= 0 || leaderBpm <= 0) continue;
      const factor = this.halfDoubleFactor(followerBpm, leaderBpm);
      const baseRatio = leaderBpm / (followerBpm * factor);

      // Match tempo EXACTLY (follower's effective BPM == leader's) and hold that
      // steady ratio. We do NOT continuously nudge the rate to chase phase: once
      // tempos are equal the grids stay aligned on their own, and constant rate
      // nudging audibly warbles the follower's pitch ("sounds like shit"). Phase
      // is set ONCE by the snap on SYNC/Smart-Fader enable (onSyncToggle /
      // phaseAlign), not corrected every tick.
      this.deps.setRateRatio(d, baseRatio);
    }
  }

  /**
   * Hold a deck on the external clock: exact tempo, plus a tiny bounded rate trim when
   * the phase drifts past 2% of a beat (audio and network clocks drift by ppm; a
   * 0.3%-capped trim is inaudible, unlike the per-tick nudging removed for deck sync).
   */
  private followExternal(d: number, c: ExternalClock): void {
    const g = this.grid(d);
    const fb = this.deps.bus.get(deckGroup(d + 1), DeckKeys.fileBpm);
    if (!g || !(fb > 0)) return;
    const f = this.halfDoubleFactor(fb, c.bpm);
    const base = c.bpm / (fb * f);
    let trim = 1;
    // no trim while an alignment seek is still landing
    if (this.deps.bus.get(deckGroup(d + 1), DeckKeys.play) > 0.5 && this.now() - (this.alignedAt[d] ?? -1e9) > 150) {
      const idx = (this.heard(d) - g.firstBeatFrame) / g.framesPerBeat;
      let err = (((c.beat / f - idx) % 1) + 1) % 1; // + = the deck is behind
      if (err > 0.5) err -= 1;
      if (Math.abs(err) > 0.02) trim = 1 + Math.max(-0.003, Math.min(0.003, err * 0.05));
    }
    this.deps.setRateRatio(d, base * trim);
  }

  dispose(): void {
    for (const t of this.playTimers) clearTimeout(t);
    for (const off of this.offs) off();
    this.offs.length = 0;
  }
}
