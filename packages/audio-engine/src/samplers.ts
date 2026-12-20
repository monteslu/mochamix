/**
 * SamplerBank: Mixxx-style sampler slots ([Sampler1..N]). Each slot holds a short clip (a
 * library track, or ONE STEM lifted from a loaded deck, e.g. the vocal as a one-shot) and
 * plays it into the music bus with its own pregain/volume and a PFL tap. Pads and
 * controller mappings drive it through the usual bus controls (cue_gotoandplay, start_play,
 * stop, repeat, eject...).
 *
 * Tempo follow (sync_enabled, default on): when the clip has a BPM and a deck is playing,
 * playbackRate = deckBpm / clipBpm, folded by octaves (a 70 BPM loop follows a 140 BPM
 * deck at 1.0x). Samples are short, so this resamples (no keylock) like Mixxx samplers.
 */

import {
  sampler,
  SamplerKeys,
  NUM_SAMPLERS,
  type ControlBus,
} from '@dj/control-bus';

/** Playback rate for a clip at `clipBpm` to sit on `targetBpm`, octave-folded into
 *  [0.75, 1.5) so it never chipmunks by more than half. 1 when either is unknown. Pure. */
export function samplerTempoRate(clipBpm: number, targetBpm: number): number {
  if (!(clipBpm > 0) || !(targetBpm > 0)) return 1;
  let r = targetBpm / clipBpm;
  while (r >= 1.5) r /= 2;
  while (r < 0.75) r *= 2;
  return r;
}

interface Slot {
  buffer: AudioBuffer | null;
  source: AudioBufferSourceNode | null;
  gain: GainNode;
  pflGate: GainNode;
  startedAt: number;
  offset: number;
  rate: number;
  name: string;
}

export interface SamplerBankDeps {
  ctx: AudioContext;
  bus: ControlBus;
  musicIn: AudioNode;
  pflIn: AudioNode;
  /** BPM of the deck samplers should follow (the playing deck), 0 if none. */
  leaderBpm: () => number;
}

export class SamplerBank {
  private readonly slots: Slot[] = [];
  private readonly offs: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval>;

  tap(index:number){return this.slots[index]?.gain}
  constructor(private readonly deps: SamplerBankDeps) {
    const { ctx, bus } = deps;
    for (let n = 1; n <= NUM_SAMPLERS; n++) {
      const g = sampler(n);
      const gain = new GainNode(ctx, { gain: 1 });
      const pflGate = new GainNode(ctx, { gain: 0 });
      gain.connect(deps.musicIn);
      gain.connect(pflGate).connect(deps.pflIn);
      const slot: Slot = { buffer: null, source: null, gain, pflGate, startedAt: 0, offset: 0, rate: 1, name: '' };
      this.slots.push(slot);
      const i = n - 1;
      const level = () =>
        gain.gain.setTargetAtTime(bus.get(g, SamplerKeys.pregain) * bus.get(g, SamplerKeys.volume), ctx.currentTime, 0.01);
      level();
      const pulse = (key: string, fn: () => void) =>
        this.offs.push(
          bus.connect(g, key, (v) => {
            if (v > 0.5) {
              fn();
              bus.set(g, key, 0);
            }
          }),
        );
      this.offs.push(
        bus.connect(g, SamplerKeys.pregain, level),
        bus.connect(g, SamplerKeys.volume, level),
        bus.connect(g, SamplerKeys.pfl, (v) => pflGate.gain.setTargetAtTime(v > 0.5 ? 1 : 0, ctx.currentTime, 0.01)),
        bus.connect(g, SamplerKeys.play, (v) => {
          if (v > 0.5 && !slot.source) this.start(i, slot.offset);
          else if (v <= 0.5 && slot.source) this.halt(i, true);
        }),
        bus.connect(g, SamplerKeys.repeat, (v) => {
          if (slot.source) slot.source.loop = v > 0.5;
        }),
      );
      pulse(SamplerKeys.cueGotoAndPlay, () => this.start(i, 0));
      pulse(SamplerKeys.startPlay, () => this.start(i, 0));
      pulse(SamplerKeys.cueGotoAndStop, () => this.halt(i, false));
      pulse(SamplerKeys.startStop, () => this.halt(i, false));
      pulse(SamplerKeys.stop, () => this.halt(i, true));
      pulse(SamplerKeys.eject, () => this.eject(i));
    }
    // ~20 Hz: play position, end-of-clip, and live tempo follow.
    this.timer = setInterval(() => this.tick(), 50);
  }

  /** Load planar float channels into slot `index` (0-based). */
  load(index: number, channels: Float32Array[], sampleRate: number, opts: { bpm?: number; name?: string } = {}): void {
    const slot = this.slots[index];
    if (!slot || !channels.length) return;
    this.halt(index, false);
    const frames = channels[0]!.length;
    const buf = this.deps.ctx.createBuffer(Math.min(2, channels.length), frames, sampleRate);
    for (let c = 0; c < buf.numberOfChannels; c++) buf.copyToChannel(channels[c]! as Float32Array<ArrayBuffer>, c);
    slot.buffer = buf;
    slot.name = opts.name ?? '';
    const g = sampler(index + 1);
    this.deps.bus.set(g, SamplerKeys.trackLoaded, 1);
    this.deps.bus.set(g, SamplerKeys.duration, buf.duration);
    this.deps.bus.set(g, SamplerKeys.fileBpm, opts.bpm ?? 0);
    this.deps.bus.set(g, SamplerKeys.playPosition, 0);
  }

  name(index: number): string {
    return this.slots[index]?.name ?? '';
  }

  private start(i: number, offsetSec: number): void {
    const slot = this.slots[i]!;
    if (!slot.buffer) return;
    this.stopSource(slot);
    const g = sampler(i + 1);
    const src = new AudioBufferSourceNode(this.deps.ctx, { buffer: slot.buffer, loop: this.deps.bus.get(g, SamplerKeys.repeat) > 0.5 });
    slot.rate = this.rateFor(i);
    src.playbackRate.value = slot.rate;
    src.connect(slot.gain);
    src.onended = () => {
      if (slot.source === src) {
        slot.source = null;
        slot.offset = 0;
        this.deps.bus.set(g, SamplerKeys.play, 0);
        this.deps.bus.set(g, SamplerKeys.playPosition, 0);
      }
    };
    src.start(0, Math.max(0, Math.min(offsetSec, slot.buffer.duration - 0.001)));
    slot.source = src;
    slot.startedAt = this.deps.ctx.currentTime - offsetSec / slot.rate;
    slot.offset = offsetSec;
    this.deps.bus.set(g, SamplerKeys.play, 1);
  }

  /** Stop; `keepPosition` = pause (play again resumes), else back to the start. */
  private halt(i: number, keepPosition: boolean): void {
    const slot = this.slots[i]!;
    if (slot.source) slot.offset = keepPosition ? this.position(i) : 0;
    else if (!keepPosition) slot.offset = 0;
    this.stopSource(slot);
    const g = sampler(i + 1);
    this.deps.bus.set(g, SamplerKeys.play, 0);
    this.deps.bus.set(g, SamplerKeys.playPosition, slot.buffer ? slot.offset / slot.buffer.duration : 0);
  }

  private eject(i: number): void {
    this.halt(i, false);
    const slot = this.slots[i]!;
    slot.buffer = null;
    slot.name = '';
    const g = sampler(i + 1);
    this.deps.bus.set(g, SamplerKeys.trackLoaded, 0);
    this.deps.bus.set(g, SamplerKeys.duration, 0);
    this.deps.bus.set(g, SamplerKeys.fileBpm, 0);
  }

  private stopSource(slot: Slot): void {
    const s = slot.source;
    slot.source = null;
    if (s) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        /* not started */
      }
      s.disconnect();
    }
  }

  private position(i: number): number {
    const slot = this.slots[i]!;
    if (!slot.buffer) return 0;
    if (!slot.source) return slot.offset;
    const t = (this.deps.ctx.currentTime - slot.startedAt) * slot.rate;
    return slot.source.loop ? t % slot.buffer.duration : Math.min(t, slot.buffer.duration);
  }

  private rateFor(i: number): number {
    const g = sampler(i + 1);
    if (this.deps.bus.get(g, SamplerKeys.syncEnabled) <= 0.5) return 1;
    return samplerTempoRate(this.deps.bus.get(g, SamplerKeys.fileBpm), this.deps.leaderBpm());
  }

  private tick(): void {
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      if (!slot.source || !slot.buffer) continue;
      const g = sampler(i + 1);
      // live tempo follow: re-anchor so position stays continuous across a rate change
      const r = this.rateFor(i);
      if (Math.abs(r - slot.rate) > 1e-4) {
        const pos = this.position(i);
        slot.rate = r;
        slot.startedAt = this.deps.ctx.currentTime - pos / r;
        slot.source.playbackRate.setTargetAtTime(r, this.deps.ctx.currentTime, 0.02);
      }
      this.deps.bus.set(g, SamplerKeys.playPosition, this.position(i) / slot.buffer.duration);
    }
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const off of this.offs) off();
    for (const s of this.slots) {
      this.stopSource(s);
      s.gain.disconnect();
      s.pflGate.disconnect();
    }
    this.slots.length = 0;
  }
}
