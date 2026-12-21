/**
 * The engine AudioWorkletProcessor — the real-time heart (the Mixxx
 * EngineMixer/EngineBuffer analog, 04-audio-engine.md §1-2). Runs on the audio
 * render thread, 128 frames per `process()` call.
 *
 * Responsibilities (M1):
 *  - hold one DeckPlayback per deck
 *  - each block, read each deck's control values from the control SAB (atomic,
 *    lock-free — the JS analog of Mixxx atomic-double ControlObjects)
 *  - produce each deck's audio into its own worklet output
 *  - publish each deck's play position back into the control SAB
 *
 * Per-channel gain/EQ/volume/crossfader live in the renderer Web Audio graph
 * (GainNode/BiquadFilterNode), so this worklet has ONE output per deck. The
 * mixer-side summing/EQ moves in here in later milestones if we need
 * sample-accurate effects, but native nodes are cheaper and glitch-free for now.
 *
 * RULE: no allocation in process(). All buffers/state are set up at construction
 * or on the (rare) message path.
 */

/// <reference lib="webworker" />

import { wrapSab, sabRead, sabWrite, type SabLayout } from '@dj/control-bus';
import { DeckPlayback } from './deck-playback.js';
import { calculateSpeed } from './rate.js';
import { WasmDvs, TIMECODES, type Timecode } from '@dj/dsp-wasm';
import { VuMeter } from './vu-meter.js';
import { makeGrid, computeSnapTarget, nearestBeatFrame } from './sync/beatgrid.js';
import type {
  DeckControlIndices,
  EngineMessage,
  LoadTrackMessage,
  LoadStemsMessage,
} from './protocol.js';

// AudioWorkletProcessor globals (provided by the audio worklet global scope).
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}
declare function registerProcessor(
  name: string,
  ctor: new (options?: unknown) => AudioWorkletProcessor,
): void;
// AudioWorkletGlobalScope provides the engine sample rate.
declare const sampleRate: number;
declare const currentFrame: number;
/** The AudioWorkletGlobalScope frame counter (0 where it does not exist, e.g. unit tests). */
const ctxFrame = (): number => (typeof currentFrame === 'number' ? currentFrame : 0);

interface DeckSlot {
  playback: DeckPlayback;
  indices: DeckControlIndices;
  vu: VuMeter;
  vuR: VuMeter;
  /** Last volume-fader value, captured for the VU publish. */
  lastVolume: number;
  /** How often to publish play position back to the bus (in blocks). */
  positionPublishCounter: number;
  /** Previous syncEnabled, to detect the 0→1 edge that triggers the phase snap. */
  lastSyncEnabled: boolean;
  /** Previous play / scratching, to re-snap on resume and scratch-release. */
  snapAfterSeek?: boolean;
  lastPlay: boolean;
  lastScratching: boolean;
}

const POSITION_PUBLISH_EVERY = 4; // ~every 4 blocks (~11ms @48k/128) → smooth UI, low churn
// VU publish cadence: ~30Hz. At 48k/128 a block is ~2.67ms, so ~11 blocks ≈ 30Hz.
const VU_PUBLISH_EVERY = 11;

class EngineProcessor extends AudioWorkletProcessor {
  private control: SabLayout | null = null;
  private decks: DeckSlot[] = [];
  private vuCounter = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<EngineMessage>) => this.onMessage(e.data);
    this.port.postMessage({ type: 'ready' });
  }

  private onMessage(msg: EngineMessage): void {
    switch (msg.type) {
      case 'init': {
        this.control = wrapSab(msg.controlBuffer, msg.controlCapacity);
        this.decks = msg.deckIndices.map((indices) => ({
          playback: new DeckPlayback(msg.sampleRate),
          indices,
          vu: new VuMeter(),
          vuR: new VuMeter(),
          lastVolume: 1,
          positionPublishCounter: 0,
          lastSyncEnabled: false,
          lastPlay: false,
          lastScratching: false,
        }));
        this.vuCounter = 0;
        break;
      }
      case 'loadTrack': {
        this.loadTrack(msg);
        break;
      }
      case "progressive": this.decks[msg.deck]?.playback.progressive(msg.buffer,msg.rate);break;
      case 'loadStems': {
        this.loadStems(msg);
        break;
      }
      case 'eject': {
        this.decks[msg.deck]?.playback.eject();
        break;
      }
      case 'seek': {
        const slot = this.decks[msg.deck];
        if (slot) {
          slot.playback.seekFrames(msg.frame);
          slot.snapAfterSeek = msg.snap;
        }
        break;
      }
      case 'dvsConfig': {
        const tc = (TIMECODES as readonly string[]).includes(msg.timecode) ? (msg.timecode as Timecode) : 'serato_2a';
        this.dvsConfig[msg.deck] = { timecode: tc, speed: msg.speed };
        this.dvsReady[msg.deck] = false; // re-init on the next enabled block
        break;
      }
      case 'seekBy': {
        const p = this.decks[msg.deck]?.playback;
        if (p) p.seekFrames(Math.max(0, p.getPositionFrames() + msg.delta));
        break;
      }
      case 'setLoop': {
        this.decks[msg.deck]?.playback.setLoop(msg.start, msg.end, msg.enabled);
        break;
      }
      case 'loopEnable': {
        this.decks[msg.deck]?.playback.setLoopEnabled(msg.enabled);
        break;
      }
    }
  }

  private loadTrack(msg: LoadTrackMessage): void {
    const slot = this.decks[msg.deck];
    if (!slot) {
      return;
    }
    // Wrap the shared sample buffer as planar Float32 channels (no copy).
    const all = new Float32Array(msg.sampleBuffer);
    const channelData: Float32Array[] = [];
    for (let c = 0; c < msg.channels; c++) {
      channelData.push(all.subarray(c * msg.frames, (c + 1) * msg.frames));
    }
    slot.playback.loadTrack({
      channelData,
      channels: msg.channels,
      frames: msg.frames,
      sampleRate: msg.trackSampleRate,
    });
    // Publish loaded state + track length immediately.
    if (this.control) {
      sabWrite(this.control, slot.indices.trackLoaded, 1);
      sabWrite(this.control, slot.indices.trackSamples, msg.frames);
      sabWrite(this.control, slot.indices.trackSampleRate, msg.trackSampleRate);
      sabWrite(this.control, slot.indices.duration, msg.frames / msg.trackSampleRate);
      sabWrite(this.control, slot.indices.playPosition, 0);
    }
  }

  private loadStems(msg: LoadStemsMessage): void {
    const slot = this.decks[msg.deck];
    if (!slot) return;
    const stems = msg.stems.map((s) => {
      const all = new Float32Array(s.sampleBuffer);
      const channelData: Float32Array[] = [];
      for (let c = 0; c < s.channels; c++) {
        channelData.push(all.subarray(c * s.frames, (c + 1) * s.frames));
      }
      return { channelData, channels: s.channels, frames: s.frames, sampleRate: msg.trackSampleRate };
    });
    slot.playback.loadStems(stems);
    const frames = stems[0]?.frames ?? 0;
    if (this.control) {
      sabWrite(this.control, slot.indices.trackLoaded, 1);
      sabWrite(this.control, slot.indices.trackSamples, frames);
      sabWrite(this.control, slot.indices.trackSampleRate, msg.trackSampleRate);
      sabWrite(this.control, slot.indices.duration, frames / msg.trackSampleRate);
      sabWrite(this.control, slot.indices.playPosition, 0);
    }
  }

  /**
   * Phase-snap a follower onto the leader's exact beat, IN THE WORKLET, using each
   * deck's sample-accurate position (not a stale UI read). Runs on the syncEnabled
   * 0→1 edge. This is the Mixxx architecture: the snap happens in the realtime
   * engine, so it actually lands precisely. (Mixxx: getNearestPositionInPhase →
   * seekExact, ported in alignedFrame.)
   */
  private phaseSnap(control: SabLayout): void {
    const sr = (i: DeckControlIndices) => i.trackSampleRate !== undefined ? sabRead(control, i.trackSampleRate) || sampleRate : sampleRate;
    for (let d = 0; d < this.decks.length; d++) {
      const slot = this.decks[d]!;
      const idx = slot.indices;

      // "Synced" = this deck is under sync/smart-fade tempo control (either sets a
      // rate override). Only such a deck phase-tracks the leader.
      const synced =
        (idx.syncEnabled !== undefined && sabRead(control, idx.syncEnabled) > 0.5) ||
        (idx.rateRatioOverride !== undefined && sabRead(control, idx.rateRatioOverride) > 0);

      const playing = sabRead(control, idx.play) > 0.5;
      const scratching = idx.scratching !== undefined && sabRead(control, idx.scratching) > 0.5;

      // Two DISTINCT snap behaviors, on different moments:
      //  - syncTrigger  → align this deck's phase to the LEADER (play/resume edge, or
      //    the SYNC button / smart-fade pulse). This is "lock to the other deck".
      //  - quantizeTrigger → snap to THIS deck's OWN nearest beat after a platter
      //    nudge (scratch release). This preserves the DJ's manual MEASURE alignment
      //    (it never moves toward the leader, and ≤¼ beat so it's never jarring) —
      //    the hold-platter-til-measures-line-up workflow. NOT downbeat (a full-bar
      //    jump would be musically jarring); just tighten sub-beat hand wobble.
      let syncTrigger = !!slot.snapAfterSeek && synced && playing;
      slot.snapAfterSeek = false;
      let quantizeTrigger = false;
      if (synced && playing && !slot.lastPlay) syncTrigger = true; // play / resume
      if (!scratching && slot.lastScratching) quantizeTrigger = true; // platter released
      // SYNC button engaged (syncEnabled 0→1): snap the grids NOW, even when the deck is
      // already playing (the common case: both decks running, you press SYNC to lock). This
      // is what made plain Sync only snap in Smart-Fader mode — Smart Fader fired a
      // syncRequest pulse, but the latching SYNC toggle had no edge handler here.
      const syncOn = idx.syncEnabled !== undefined && sabRead(control, idx.syncEnabled) > 0.5;
      if (syncOn && !slot.lastSyncEnabled) syncTrigger = true;
      if (idx.syncRequest !== undefined && sabRead(control, idx.syncRequest) > 0.5) {
        syncTrigger = true;
        sabWrite(control, idx.syncRequest, 0); // consume the pulse
      }
      slot.lastPlay = playing;
      slot.lastScratching = scratching;
      slot.lastSyncEnabled = syncOn;

      // Platter-release behavior is configurable (platterReleaseMode):
      //   0 = stay where the hand left it (no snap)
      //   1 = quantize to THIS deck's own nearest beat (default; preserves manual
      //       measure alignment, ≤¼ beat, never jarring) — done here, independent of sync
      //   2 = re-sync phase to the leader deck (route through the sync path below)
      if (quantizeTrigger) {
        const mode = idx.platterReleaseMode !== undefined ? sabRead(control, idx.platterReleaseMode) : 1;
        const partner = this.decks[d ^ 1]?.indices;
        const partnerPlaying = partner && sabRead(control, partner.play) > 0.5 && sabRead(control, partner.fileBpm) > 0;
        if (mode >= 1.5 || (mode >= 0.5 && synced && playing && partnerPlaying)) {
          // While mixing, snap to the other playing grid at its current phase.
          syncTrigger = true;
        } else if (mode >= 0.5 && idx.fileBpm !== undefined && sabRead(control, idx.fileBpm) > 0) {
          // mode 1: quantize to own grid
          const g = makeGrid(
            sabRead(control, idx.fileBpm),
            idx.firstBeatFrame !== undefined ? Math.max(0, sabRead(control, idx.firstBeatFrame)) : 0,
            sr(idx),
          );
          if (g) {
            const pos = slot.playback.getPositionFrames();
            const nearest = nearestBeatFrame(g, pos);
            slot.playback.seekFrames(nearest);
            this.publishPosition(control, idx, slot, ctxFrame());
          }
        }
        // mode 0: nothing — stay where the hand left it
      }

      if (!syncTrigger) continue;

      // find a leader: another deck with a bpm that is actually PLAYING — snapping to
      // a paused leader gives a garbage phase (the bug: aligned to pos 0 pre-grid).
      let leader = -1;
      for (let o = 0; o < this.decks.length; o++) {
        if (o === d) continue;
        if (d < 2 && o >= 2 && sabRead(control, idx.smartActive) > 0.5) continue;
        const oi = this.decks[o]!.indices;
        if (oi.fileBpm === undefined || sabRead(control, oi.fileBpm) <= 0) continue;
        if (sabRead(control, oi.play) > 0.5) { leader = o; break; }
      }
      if (leader < 0) continue; // no playing leader → nothing meaningful to align to

      const li = this.decks[leader]!.indices;
      const leaderBpm = sabRead(control, li.fileBpm!);
      const followerBpm = idx.fileBpm !== undefined ? sabRead(control, idx.fileBpm) : 0;
      if (leaderBpm <= 0 || followerBpm <= 0) continue;

      const lg = makeGrid(leaderBpm, li.firstBeatFrame !== undefined ? Math.max(0, sabRead(control, li.firstBeatFrame)) : 0, sr(li));
      const fg = makeGrid(followerBpm, idx.firstBeatFrame !== undefined ? Math.max(0, sabRead(control, idx.firstBeatFrame)) : 0, sr(idx));
      if (!lg || !fg) continue;

      // EXACT positions straight from the playback (sample-accurate, not the bus)
      const leaderPos = this.decks[leader]!.playback.getPositionFrames();
      const followerPos = slot.playback.getPositionFrames();
      const target = computeSnapTarget(lg, leaderPos, fg, followerPos);
      slot.playback.seekFrames(target);
      this.publishPosition(control, idx, slot, ctxFrame());
    }
  }

  /**
   * Publish a deck's position with the context frame it plays at (written after the
   * position, so a reader that re-reads the stamp can detect a torn pair). With
   * getOutputTimestamp the main thread turns that into the exact frame being HEARD.
   */
  private publishPosition(control: SabLayout, idx: DeckControlIndices, slot: DeckSlot, atFrame: number): void {
    sabWrite(control, idx.playPosition, slot.playback.getPositionFraction());
    if (idx.positionStamp !== undefined) sabWrite(control, idx.positionStamp, atFrame);
  }

  /** Vinyl control: one decoder module for all decks, created on first use. */
  private dvs: WasmDvs | null = null;
  private dvsReady: boolean[] = [];
  private dvsConfig: Array<{ timecode: Timecode; speed: number }> = [];

  /**
   * Decode deck `d`'s timecode input for this block. Returns the platter speed to play
   * at (signed), or null when vinyl control is off for the deck. Absolute mode also
   * follows the record's position (needle drops) when it drifts > 100 ms.
   */
  private vinyl(control: SabLayout, idx: DeckControlIndices, slot: DeckSlot, d: number, input: Float32Array[] | undefined, numFrames: number): number | null {
    if (idx.vcEnabled === undefined || sabRead(control, idx.vcEnabled) <= 0.5) {
      if (this.dvsReady[d]) {
        this.dvs?.stop(d);
        this.dvsReady[d] = false;
        if (idx.vcStatus !== undefined) sabWrite(control, idx.vcStatus, 0);
      }
      return null;
    }
    this.dvs ??= new WasmDvs();
    if (!this.dvsReady[d]) {
      const c = this.dvsConfig[d] ?? { timecode: 'serato_2a', speed: 1 };
      this.dvsReady[d] = this.dvs.init(d, c.timecode, c.speed, sampleRate);
    }
    if (!input || input.length === 0) {
      // no signal at all (input disconnected): the record is stopped
      if (idx.vcStatus !== undefined) sabWrite(control, idx.vcStatus, 3);
      if (idx.vcRate !== undefined) sabWrite(control, idx.vcRate, 0);
      return 0;
    }
    this.dvs.submit(d, input[0]!, input[1] ?? input[0]!, numFrames);
    const pitch = this.dvs.pitch(d);
    const posMs = this.dvs.positionMs(d);
    if (idx.vcRate !== undefined) sabWrite(control, idx.vcRate, pitch);
    if (idx.vcStatus !== undefined) sabWrite(control, idx.vcStatus, posMs >= 0 ? 1 : Math.abs(pitch) > 0.05 ? 2 : 3);
    const mode = idx.vcMode !== undefined ? sabRead(control, idx.vcMode) : 0;
    if (mode < 0.5 && posMs >= 0 && Math.abs(pitch) > 0.1) {
      const trackSr = idx.trackSampleRate !== undefined ? sabRead(control, idx.trackSampleRate) || sampleRate : sampleRate;
      const target = (posMs / 1000) * trackSr;
      if (Math.abs(slot.playback.getPositionFrames() - target) > 0.1 * trackSr) slot.playback.seekFrames(target);
    }
    return pitch;
  }

  override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const control = this.control;
    if (!control) {
      return true;
    }
    this.phaseSnap(control);

    for (let d = 0; d < this.decks.length; d++) {
      const slot = this.decks[d]!;
      // Two outputs per deck: [2d] the mix, [2d+1] the Stem FX send.
      const out = outputs[d * 2];
      const send = outputs[d * 2 + 1];
      if (!out || out.length === 0) {
        continue;
      }
      const numFrames = out[0]!.length;
      const idx = slot.indices;

      const playing = sabRead(control, idx.play) > 0.5;
      const rate = sabRead(control, idx.rate);
      const rateRange = sabRead(control, idx.rateRange);
      const rateDir = sabRead(control, idx.rateDirection) >= 0 ? 1 : -1;
      const pregain = sabRead(control, idx.pregain);
      const keylock = sabRead(control, idx.keylock) > 0.5;
      const pitch = idx.pitch !== undefined ? sabRead(control, idx.pitch) : 0;
      const formant = idx.formantPreserve === undefined || sabRead(control, idx.formantPreserve) > 0.5;
      const ratioOverride = sabRead(control, idx.rateRatioOverride);
      const scratching = idx.scratching !== undefined && sabRead(control, idx.scratching) > 0.5;
      const scratchRate = idx.scratchRate !== undefined ? sabRead(control, idx.scratchRate) : 0;
      // Reverse: latched `reverse` or momentary `reverseroll` (censor). reverseroll
      // engages slip so playback returns to where it WOULD be on release.
      const reverse = idx.reverse !== undefined && sabRead(control, idx.reverse) > 0.5;
      const reverseRoll = idx.reverseRoll !== undefined && sabRead(control, idx.reverseRoll) > 0.5;
      const reversing = reverse || reverseRoll;
      // Slip mode: setSlip is edge-idempotent (acts only on on/off transitions), so
      // pushing the current value every block is safe and keeps the ghost in sync.
      // reverseroll forces slip on for its duration (the ghost runs forward underneath).
      if (idx.slipEnabled !== undefined) {
        slot.playback.setSlip(reverseRoll || sabRead(control, idx.slipEnabled) > 0.5);
      }

      // Scratch OVERRIDES everything: signed speed (negative = reverse), and it
      // sounds even when the deck is "stopped" (vinyl moves under the hand).
      // Keylock is forced off while scratching (pitch follows the hand).
      // Vinyl control: the record IS the transport (like a hand on the platter)
      const vinylSpeed = this.vinyl(control, idx, slot, d, inputs[d], numFrames);
      slot.playback.setKeylock(keylock && !scratching && vinylSpeed === null);
      // Key shift (semitones), independent of keylock. Forced off while scratching
      // (pitch follows the hand). The scaler is created lazily on first non-zero shift.
      slot.playback.setPitch(scratching ? 0 : pitch, formant);
      let speed: number;
      let processPlaying: boolean;
      if (scratching) {
        speed = scratchRate;
        processPlaying = true;
      } else if (vinylSpeed !== null) {
        speed = vinylSpeed;
        processPlaying = Math.abs(vinylSpeed) > 0.005;
      } else {
        // Sync / smart fader can force a rate ratio beyond the slider's range.
        speed = ratioOverride > 0 ? ratioOverride : calculateSpeed(rate, rateRange, rateDir);
        // Tempo nudge (pitch-bend): a held button adds a temp delta to the speed (Mixxx
        // rate_temp_*). Additive so it bends ON TOP of sync/slider without disturbing them.
        const rateTemp = idx.rateTemp !== undefined ? sabRead(control, idx.rateTemp) : 0;
        speed += rateTemp;
        // Reverse flips the sign of the (musical) speed. The slip ghost still advances
        // FORWARD (it tracks musical position), so reverseroll snaps back correctly.
        if (reversing) speed = -speed;
        processPlaying = playing;
      }

      // Stem decks: push the 4 per-stem gains before mixing (cheap, only when stems
      // are loaded). This is the live-mashup control — mute/solo a stem in real time.
      if (slot.playback.hasStems()) {
        slot.playback.setStemGain(0, sabRead(control, idx.stemGain0));
        slot.playback.setStemGain(1, sabRead(control, idx.stemGain1));
        slot.playback.setStemGain(2, sabRead(control, idx.stemGain2));
        slot.playback.setStemGain(3, sabRead(control, idx.stemGain3));
        // Per-stem key shift (e.g. transpose only the vocal). Effective shift = deck
        // pitch + this stem's pitch, so the deck knob moves everything together.
        if (idx.stemPitch0 !== undefined) {
          slot.playback.setStemPitch(0, pitch + sabRead(control, idx.stemPitch0), formant);
          slot.playback.setStemPitch(1, pitch + sabRead(control, idx.stemPitch1), formant);
          slot.playback.setStemPitch(2, pitch + sabRead(control, idx.stemPitch2), formant);
          slot.playback.setStemPitch(3, pitch + sabRead(control, idx.stemPitch3), formant);
        }
      }

      slot.playback.setSendStem(Math.round(sabRead(control, idx.stemFxStem)));
      const stillPlaying = slot.playback.process(out, numFrames, speed, processPlaying, send);

      // Apply pregain inline (cheap; the renderer applies EQ/volume/xfader after).
      if (pregain !== 1) {
        // (two loops, no array spread: nothing may allocate on the audio thread)
        for (let c = 0; c < out.length; c++) {
          const ch = out[c]!;
          for (let i = 0; i < numFrames; i++) ch[i]! *= pregain;
        }
        if (send) {
          for (let c = 0; c < send.length; c++) {
            const ch = send[c]!;
            for (let i = 0; i < numFrames; i++) ch[i]! *= pregain;
          }
        }
      }

      // Meter the (post-pregain) deck signal. Measure channel 0 (cheap; stereo
      // VU split can come later). Applies the volume fader's contribution so the
      // meter reflects what's sent to the mix.
      const volume = sabRead(control, idx.volume);
      slot.vu.process(out[0]!, numFrames);
      slot.vuR.process(out[1] ?? out[0]!, numFrames);
      sabWrite(control, idx.playIndicator, playing ? 1 : 0);

      // Publish effective rate ratio + position (rate-limited).
      sabWrite(control, idx.rateRatio, speed);
      // Mixxx's [ChannelN],bpm: the tempo you hear (file bpm x the musical tempo ratio,
      // not the scratch rate). Mappings, MIDI clock, Auto DJ and Link read it.
      if (idx.bpm !== undefined && idx.fileBpm !== undefined && !scratching) {
        const tempo = ratioOverride > 0 ? ratioOverride : calculateSpeed(rate, rateRange, rateDir);
        const bpm = sabRead(control, idx.fileBpm) * tempo;
        if (sabRead(control, idx.bpm) !== bpm) sabWrite(control, idx.bpm, bpm);
      }
      if (++slot.positionPublishCounter >= POSITION_PUBLISH_EVERY) {
        slot.positionPublishCounter = 0;
        this.publishPosition(control, idx, slot, ctxFrame() + numFrames);
      }

      // Auto-stop at end of track.
      if (playing && !stillPlaying && slot.playback.hasTrack()) {
        sabWrite(control, idx.play, 0);
        this.port.postMessage({ type: 'trackEnded', deck: d });
      }

      // Stash volume for the VU publish below (avoids a second sabRead).
      slot.lastVolume = volume;
    }

    // Publish VU meters at ~30Hz (one cadence for all decks).
    if (++this.vuCounter >= VU_PUBLISH_EVERY) {
      this.vuCounter = 0;
      for (const slot of this.decks) {
        const vol = slot.lastVolume ?? 1;
        const l = Math.min(1, slot.vu.getLevel() * vol);
        const r = Math.min(1, slot.vuR.getLevel() * vol);
        sabWrite(control, slot.indices.vuMeter, Math.max(l, r));
        sabWrite(control, slot.indices.vuMeterL, l);
        sabWrite(control, slot.indices.vuMeterR, r);
        sabWrite(control, slot.indices.peakIndicator, slot.vu.isClipped() || slot.vuR.isClipped() ? 1 : 0);
        slot.vu.resetPeak();
        slot.vuR.resetPeak();
      }
    }

    return true;
  }
}

registerProcessor('dj-engine', EngineProcessor);

/**
 * Master-bus meter: a 1-input/0-output tap on the summed master signal (post master
 * gain) that publishes [Master] vu_meter(_left/_right) + peak_indicator(_left/_right)
 * into the control SAB at ~30Hz. Controllers light their master LEDs from these.
 */
interface MeterInit {
  type: 'init';
  controlBuffer: SharedArrayBuffer;
  controlCapacity: number;
  indices: { vu: number; vuL: number; vuR: number; peak: number; peakL: number; peakR: number };
}
class MeterProcessor extends AudioWorkletProcessor {
  private control: SabLayout | null = null;
  private idx: MeterInit['indices'] | null = null;
  private l = new VuMeter();
  private r = new VuMeter();
  private counter = 0;
  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<MeterInit>) => {
      if (e.data.type !== 'init') return;
      this.control = wrapSab(e.data.controlBuffer, e.data.controlCapacity);
      this.idx = e.data.indices;
    };
  }
  override process(inputs: Float32Array[][]): boolean {
    const ch = inputs[0];
    const control = this.control;
    const idx = this.idx;
    if (!ch || ch.length === 0 || !control || !idx) return true;
    const n = ch[0]!.length;
    this.l.process(ch[0]!, n);
    this.r.process(ch[1] ?? ch[0]!, n);
    if (++this.counter >= VU_PUBLISH_EVERY) {
      this.counter = 0;
      const l = Math.min(1, this.l.getLevel());
      const r = Math.min(1, this.r.getLevel());
      sabWrite(control, idx.vu, Math.max(l, r));
      sabWrite(control, idx.vuL, l);
      sabWrite(control, idx.vuR, r);
      sabWrite(control, idx.peak, this.l.isClipped() || this.r.isClipped() ? 1 : 0);
      sabWrite(control, idx.peakL, this.l.isClipped() ? 1 : 0);
      sabWrite(control, idx.peakR, this.r.isClipped() ? 1 : 0);
      this.l.resetPeak();
      this.r.resetPeak();
    }
    return true;
  }
}
registerProcessor('dj-meter', MeterProcessor);
