/**
 * Engine — the renderer-side audio engine controller (the main-thread half of
 * Mixxx's EngineMixer + PlayerManager, 03-architecture.md §4, 04-audio-engine.md
 * §1). It:
 *   - creates the AudioContext + loads the engine worklet
 *   - hands the worklet the control SAB + per-deck control indices
 *   - builds a Web Audio channel strip per deck (EQ/volume/crossfader)
 *   - subscribes to the control bus and pushes values onto AudioParams (UI side)
 *     and lets the worklet read the rest from the SAB (engine side)
 *   - loads decoded tracks into shared sample buffers for the worklet
 *
 * The control bus is the single source of truth; this class is glue between it,
 * the worklet, and the Web Audio graph.
 */

import {
  ControlBus,
  deck as deckGroup,
  DeckKeys,
  MASTER,
  MasterKeys,
  effectUnit,
  effectGroupEnableKey,
  EffectUnitKeys,
  NUM_EFFECT_UNITS,
  type RegisteredControl,
} from '@dj/control-bus';
import { createDeckGraph, eqKnobToDb, type DeckGraphNodes } from './deck-graph.js';
import { createMixBuses, type BusNodes } from './mix-buses.js';
import { AudioOutputRouter, type OutputDevice } from './audio-output.js';
import type { BusType } from './mix-buses.js';
import { crossfaderGainForChannel, orientationFromValue } from './crossfader.js';
import type { DeckControlIndices, EngineMessage, WorkletMessage } from './protocol.js';
import type { DecodedTrack } from './decoded-track.js';
import { CueControl } from './controls/cue-control.js';
import { InputManager } from './inputs.js';
import { isVariableTempo, beatsFromDownbeats, nearestBeat } from './sync/beatmap.js';
import { EFFECT_CATALOG } from './effects/effect-unit-control.js';
import { SamplerBank } from './samplers.js';
import type { EqType } from './deck-graph.js';
import { LoopControl } from './controls/loop-control.js';
import { RateControl } from './controls/rate-control.js';
import { SmartFader } from './sync/smart-fader.js';
import { SyncController, type ExternalClock } from './sync/sync-controller.js';
import { makeGrid, nearestBeatFrame } from './sync/beatgrid.js';
import { EffectUnit } from './effects/effect-unit.js';
import { EffectUnitControl } from './effects/effect-unit-control.js';

export interface EngineOptions {
  bus: ControlBus;
  numDecks: number;
  /** URL of the bundled engine worklet module (built by the app's bundler). */
  workletUrl: string | URL;
}

const RAMP = 0.012; // 12ms param ramp — matches Mixxx's anti-zipper gain ramping

function requireIndex(reg: RegisteredControl | undefined, what: string): number {
  if (!reg) {
    throw new Error(`Engine: control ${what} not registered (define standardControls first)`);
  }
  return reg.index;
}

export class Engine {
  private readonly bus: ControlBus;
  private readonly numDecks: number;
  private readonly workletUrl: string | URL;

  private starting: Promise<void> | null = null;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private masterMeter: AudioWorkletNode | null = null;
  private fxTempoTimer: ReturnType<typeof setInterval> | null = null;
  private stemFxUnits: EffectUnit[] = [];
  /** Mic / aux input channels (null until start()). */
  inputs: InputManager | null = null;
  /** Sampler slots (null until start()). */
  samplers: SamplerBank | null = null;
  private buses: BusNodes | null = null;
  private busesDispose: (() => void) | null = null;
  private router: AudioOutputRouter | null = null;
  private deckGraphs: DeckGraphNodes[] = [];
  private disconnects: Array<() => void> = [];
  private cueControls: CueControl[] = [];
  private loopControls: LoopControl[] = [];
  private smartFader: SmartFader | null = null;
  private syncController: SyncController | null = null;
  private externalClock: (() => ExternalClock | null) | null = null;

  /** Follow an external tempo/phase source (Ableton Link) with SYNC'd decks; null stops. */
  setExternalSyncClock(fn: (() => ExternalClock | null) | null): void {
    this.externalClock = fn;
    this.syncController?.setExternalClock(fn);
  }

  /**
   * The deck frame being HEARD at performance time `atMs` (default now): the published
   * position, carried along by the deck's speed from the context frame it was rendered
   * at to the context frame the output is playing (getOutputTimestamp). Exact to the
   * frame regardless of audio buffer size or render bursts; used for Link phase.
   */
  audibleFrame(d: number, atMs: number = performance.now()): number {
    const g = deckGroup(d + 1);
    const frames = this.bus.get(g, DeckKeys.trackSamples);
    let stamp = 0;
    let frac = 0;
    for (let i = 0; i < 3; i++) {
      stamp = this.bus.get(g, DeckKeys.positionStamp);
      frac = this.bus.get(g, DeckKeys.playPosition);
      if (this.bus.get(g, DeckKeys.positionStamp) === stamp) break;
    }
    const pos = frac * frames;
    const ctx = this.ctx;
    if (!ctx || !(stamp > 0)) return pos;
    const sr = ctx.sampleRate;
    const ts = ctx.getOutputTimestamp?.();
    const heard =
      ts && ts.performanceTime
        ? ((ts.contextTime ?? 0) + (atMs - ts.performanceTime) / 1000) * sr
        : (ctx.currentTime - this.outputLatencySec()) * sr;
    const playing = this.bus.get(g, DeckKeys.play) > 0.5 || this.bus.get(g, DeckKeys.scratching) > 0.5;
    const trackSr = this.bus.get(g, DeckKeys.trackSampleRate) || sr;
    const speed = playing ? this.bus.get(g, DeckKeys.rateRatio) * (trackSr / sr) : 0;
    return pos + (heard - stamp) * speed;
  }

  private vinylIn: Array<{ node: AudioNode; stream?: MediaStream } | null> = [];

  /** Vinyl control setup for deck `d`: timecode (Mixxx name) and record speed (1 = 33, 1.35 = 45). */
  setVinylConfig(d: number, timecode: string, speed: number): void {
    this.node?.port.postMessage({ type: 'dvsConfig', deck: d, timecode, speed } satisfies EngineMessage);
  }

  /** Feed deck `d`'s vinyl-control input from any stereo node (null disconnects). */
  setVinylInputNode(d: number, node: AudioNode | null): void {
    const cur = this.vinylIn[d];
    if (cur) {
      try {
        cur.node.disconnect();
      } catch {
        /* already gone */
      }
      for (const t of cur.stream?.getTracks() ?? []) t.stop();
      this.vinylIn[d] = null;
    }
    if (node && this.node) {
      node.connect(this.node, 0, d);
      this.vinylIn[d] = { node };
    }
  }

  /**
   * Feed deck `d`'s vinyl control from an audio interface's channel pair (0 = 1/2,
   * 2 = 3/4, ...), raw: no echo cancellation / noise suppression / AGC, which would
   * destroy the timecode.
   */
  async setVinylInputDevice(d: number, deviceId: string | null, firstChannel = 0): Promise<void> {
    const ctx = this.ctx;
    if (!deviceId || !ctx) {
      this.setVinylInputNode(d, null);
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: firstChannel + 2 },
      },
    });
    const src = ctx.createMediaStreamSource(stream);
    const split = ctx.createChannelSplitter(Math.max(2, src.channelCount));
    const merge = ctx.createChannelMerger(2);
    src.connect(split);
    split.connect(merge, Math.min(firstChannel, src.channelCount - 1), 0);
    split.connect(merge, Math.min(firstChannel + 1, src.channelCount - 1), 1);
    this.setVinylInputNode(d, merge);
    this.vinylIn[d]!.stream = stream;
  }

  /** Shift a deck by `delta` frames from wherever it is when the engine gets it. */
  seekBy(d: number, delta: number): void {
    this.node?.port.postMessage({ type: 'seekBy', deck: d, delta } satisfies EngineMessage);
  }

  /** Seconds between rendering a frame and hearing it (for clock alignment). */
  outputLatencySec(): number {
    const c = this.ctx as (AudioContext & { outputLatency?: number }) | null;
    return (c?.baseLatency ?? 0) + (c?.outputLatency ?? 0);
  }
  private rateControl: RateControl | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private quickEffects: EffectUnit[] = [];
  private effectUnits: EffectUnit[] = [];
  private effectUnitControls: EffectUnitControl[] = [];

  constructor(opts: EngineOptions) {
    this.bus = opts.bus;
    this.numDecks = opts.numDecks;
    this.workletUrl = opts.workletUrl;
  }

  get audioContext(): AudioContext | null {
    return this.ctx;
  }

  /** AudioContext latency hint: 'interactive' (lowest), 'balanced', 'playback', or
   *  seconds. Read at start(); changing it later needs an app reload. */
  latencyHint: AudioContextLatencyCategory | number = 'interactive';

  /** Deck EQ: Linkwitz-Riley isolator (Mixxx default) or shelving. Read at start(). */
  eqType: EqType = 'isolator';

  /** Measured audio latency in ms: the graph's base latency + the device output latency. */
  latencyMs(): { base: number; output: number; sampleRate: number } | null {
    const c = this.ctx;
    if (!c) return null;
    return {
      base: (c.baseLatency ?? 0) * 1000,
      output: ((c as AudioContext & { outputLatency?: number }).outputLatency ?? 0) * 1000,
      sampleRate: c.sampleRate,
    };
  }

  /** Boot the audio graph. Must be called from a user gesture (autoplay policy). */
  start(): Promise<void> {
    // UI startup and an MCP load can overlap. A context exists before its worklet does.
    if (this.starting) return this.starting;
    if (this.ctx) return Promise.resolve();
    this.starting = this.startGraph()
      .catch(async (error) => {
        await this.dispose();
        throw error;
      })
      .finally(() => { this.starting = null; });
    return this.starting;
  }

  private async startGraph(): Promise<void> {
    const ctx = new AudioContext({ latencyHint: this.latencyHint });
    this.ctx = ctx;

    await ctx.audioWorklet.addModule(this.workletUrl);

    // The engine node has one output per deck (each is stereo).
    const node = new AudioWorkletNode(ctx, 'dj-engine', {
      // one stereo input per deck: its vinyl-control (DVS) timecode signal; unconnected
      // inputs cost nothing
      numberOfInputs: this.numDecks,
      // two stereo outputs per deck: the mix, and the Stem FX send
      numberOfOutputs: this.numDecks * 2,
      outputChannelCount: new Array(this.numDecks * 2).fill(2),
    });
    this.node = node;
    node.port.onmessage = (e: MessageEvent<WorkletMessage>) => this.onWorkletMessage(e.data);

    // Output buses (master / booth / headphone-PFL), following Mixxx's model:
    // one engine clock produces labeled bus outputs; the routing layer (the app)
    // sends each bus to a chosen device. By default master → ctx.destination.
    const { nodes: buses, dispose: busesDispose } = createMixBuses(ctx, this.bus);
    this.buses = buses;
    this.busesDispose = busesDispose;
    // The router owns all bus→device routing (master defaults to ctx.destination).
    this.router = new AudioOutputRouter(ctx, buses);
    // Mic / aux inputs (talkover + ducking). Devices are assigned later by the app.
    this.inputs = new InputManager(ctx, this.bus, buses);
    // Sampler slots: follow the tempo of a playing deck (the louder one if both play).
    this.samplers = new SamplerBank({
      ctx,
      bus: this.bus,
      musicIn: buses.musicIn,
      pflIn: buses.pflIn,
      leaderBpm: () => {
        let best = 0;
        let bestVol = -1;
        for (let d = 0; d < this.numDecks; d++) {
          const g = deckGroup(d + 1);
          if (this.bus.get(g, DeckKeys.play) <= 0.5) continue;
          const vol = this.bus.get(g, DeckKeys.volume);
          if (vol > bestVol) {
            bestVol = vol;
            best = this.bus.get(g, DeckKeys.bpm) || this.bus.get(g, DeckKeys.fileBpm);
          }
        }
        return best;
      },
    });
    void this.router.setDevice('master', 'default');

    // Build each deck strip: output (post-xfader) → masterIn, pflOutput → pflIn.
    const deckIndices: DeckControlIndices[] = [];
    for (let d = 0; d < this.numDecks; d++) {
      const g = createDeckGraph(ctx, this.eqType);
      node.connect(g.input, d * 2, 0);
      this.installStemFx(d, ctx, node, g);
      g.output.connect(buses.musicIn);
      g.pflOutput.connect(buses.pflIn);
      this.deckGraphs.push(g);
      deckIndices.push(this.deckIndexMap(d));
      this.wireDeckParams(d, g);
      this.installDeckControls(d, ctx.sampleRate);
      this.installQuickEffect(d, ctx, deckGroup(d + 1));
    }

    // Effect rack: N send/return units fed by any deck routed through them.
    this.installEffectRack(ctx, buses.musicIn);

    // Publish the real AudioContext sample rate so the waveform grid math uses it
    // (not a hardcoded 48000) — wrong SR drifts the beat grid out of alignment.
    this.bus.set(MASTER, MasterKeys.sampleRate, ctx.sampleRate);

    // Beat sync: phase-lock on SYNC + publish beat distances. Created before the
    // Smart Fader so the latter can reuse its phase-align on activate.
    this.syncController = new SyncController({
      bus: this.bus,
      numDecks: this.numDecks,
      sampleRate: ctx.sampleRate,
      setRateRatio: (deckIndex, ratio) => this.setRateRatioOverride(deckIndex, ratio),
      positionFrames: (d) => this.positionFrames(d),
      trackFrames: (d) => this.bus.get(deckGroup(d + 1), DeckKeys.trackSamples),
      seekFrames: (d, frame) => this.seekFrames(d, frame),
      audibleFrames: (d) => this.audibleFrame(d),
      seekBy: (d, delta) => this.seekBy(d, delta),
    });
    if (this.externalClock) this.syncController.setExternalClock(this.externalClock);

    // Tempo nudge (pitch-bend): held rate_temp_* buttons add a temp delta to speed.
    this.rateControl = new RateControl({ bus: this.bus, numDecks: this.numDecks });

    // Smart Fader (our fork feature, 09): crossfader drives a tempo blend. On
    // activate it beat-aligns the right deck to the left via the SyncController.
    this.smartFader = new SmartFader({
      bus: this.bus,
      // Unity still means locked. Zero is reserved for releasing the override.
      setRateRatio: (d, ratio) => this.bus.set(deckGroup(d + 1), DeckKeys.rateRatioOverride,
        this.bus.get(MASTER, MasterKeys.smartFaderActive) ? ratio : 0),
      // Ask the WORKLET to phase-snap deck 2 onto deck 1 (sample-accurate), the
      // same engine-side snap the SYNC button uses — NOT the old renderer seek.
      alignDecks: () => this.bus.set(deckGroup(2), DeckKeys.syncRequest, 1),
    });
    // Periodic phase hold + beat-distance publish (~60 Hz). Skipped while Smart
    // Fader is active (it owns the rate then).
    this.syncTimer = setInterval(() => {
      if (this.smartFader?.isActive()) return;
      this.syncController?.tick();
    }, 16);

    // Initialize the worklet with the control SAB + index maps.
    const sab = this.bus.sab;
    if (!sab) {
      throw new Error('Engine requires the ControlBus to have a SAB mirror enabled');
    }
    const init: EngineMessage = {
      type: 'init',
      controlBuffer: sab.buffer,
      controlCapacity: sab.capacity,
      numDecks: this.numDecks,
      deckIndices,
      sampleRate: ctx.sampleRate,
    };
    node.port.postMessage(init);

    // Master meter: tap the summed master bus and publish [Master] VU/peak.
    const meter = new AudioWorkletNode(ctx, 'dj-meter', { numberOfInputs: 1, numberOfOutputs: 0 });
    const mr = (key: string) => requireIndex(this.bus.registration(MASTER, key), `[Master],${key}`);
    meter.port.postMessage({
      type: 'init',
      controlBuffer: sab.buffer,
      controlCapacity: sab.capacity,
      indices: {
        vu: mr(MasterKeys.vuMeter),
        vuL: mr(MasterKeys.vuMeterL),
        vuR: mr(MasterKeys.vuMeterR),
        peak: mr(MasterKeys.peakIndicator),
        peakL: mr(MasterKeys.peakIndicatorL),
        peakR: mr(MasterKeys.peakIndicatorR),
      },
    });
    buses.master.connect(meter);
    this.masterMeter = meter;

    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
  }

  /** Resolve the SAB index map the worklet needs for deck `d` (0-based). */
  private deckIndexMap(d: number): DeckControlIndices {
    const g = deckGroup(d + 1);
    const r = (key: string) => requireIndex(this.bus.registration(g, key), `${g},${key}`);
    return {
      play: r(DeckKeys.play),
      playPosition: r(DeckKeys.playPosition),
      // grid + sync so the worklet can phase-snap with its OWN exact position
      // (Mixxx does the snap in the realtime engine, not from a stale UI read).
      fileBpm: r(DeckKeys.fileBpm),
      firstBeatFrame: r(DeckKeys.firstBeatFrame),
      smartActive: requireIndex(this.bus.registration(MASTER, MasterKeys.smartFaderActive), 'smart_fader_active'),
      syncEnabled: r(DeckKeys.syncEnabled),
      syncRequest: r(DeckKeys.syncRequest),
      rate: r(DeckKeys.rate),
      rateTemp: r(DeckKeys.rateTemp),
      rateRange: r(DeckKeys.rateRange),
      rateDirection: r(DeckKeys.rateDirection),
      rateRatio: r(DeckKeys.rateRatio),
      positionStamp: r(DeckKeys.positionStamp),
      bpm: r(DeckKeys.bpm),
      rateRatioOverride: r(DeckKeys.rateRatioOverride),
      scratching: r(DeckKeys.scratching),
      slipEnabled: r(DeckKeys.slipEnabled),
      reverse: r(DeckKeys.reverse),
      reverseRoll: r(DeckKeys.reverseRoll),
      scratchRate: r(DeckKeys.scratchRate),
      vcEnabled: r(DeckKeys.vinylcontrolEnabled),
      vcMode: r(DeckKeys.vinylcontrolMode),
      vcStatus: r(DeckKeys.vinylcontrolStatus),
      vcRate: r(DeckKeys.vinylcontrolRate),
      quantize: r(DeckKeys.quantize),
      platterReleaseMode: r(DeckKeys.platterReleaseMode),
      keylock: r(DeckKeys.keylock),
      pregain: r(DeckKeys.pregain),
      volume: r(DeckKeys.volume),
      trackLoaded: r(DeckKeys.trackLoaded),
      trackSamples: r(DeckKeys.trackSamples),
      duration: r(DeckKeys.duration),
      vuMeter: r(DeckKeys.vuMeter),
      vuMeterL: r(DeckKeys.vuMeterL),
      vuMeterR: r(DeckKeys.vuMeterR),
      peakIndicator: r(DeckKeys.peakIndicator),
      playIndicator: r(DeckKeys.playIndicator),
      trackSampleRate: r(DeckKeys.trackSampleRate),
      stemGain0: r(DeckKeys.stemGain0),
      stemGain1: r(DeckKeys.stemGain1),
      stemGain2: r(DeckKeys.stemGain2),
      stemGain3: r(DeckKeys.stemGain3),
      pitch: r(DeckKeys.pitch),
      stemPitch0: r(DeckKeys.stemPitch0),
      stemPitch1: r(DeckKeys.stemPitch1),
      stemPitch2: r(DeckKeys.stemPitch2),
      stemPitch3: r(DeckKeys.stemPitch3),
      formantPreserve: r(DeckKeys.formantPreserve),
      stemFxStem: r(DeckKeys.stemFxStem),
    };
  }

  /** Subscribe to a deck's UI-side controls and push them onto AudioParams. */
  private wireDeckParams(d: number, g: DeckGraphNodes): void {
    const grp = deckGroup(d + 1);
    const setParam = (param: AudioParam, value: number) => {
      const t = this.ctx!.currentTime;
      param.setTargetAtTime(value, t, RAMP / 3);
    };

    // volume (0 while the channel MUTE is engaged)
    const applyVolume = () =>
      setParam(g.volume.gain, this.bus.get(grp, DeckKeys.mute) > 0.5 ? 0 : this.bus.get(grp, DeckKeys.volume));
    applyVolume();
    this.disconnects.push(
      this.bus.connect(grp, DeckKeys.volume, applyVolume),
      this.bus.connect(grp, DeckKeys.mute, applyVolume),
    );

    // EQ bands (knob 0..1..4 → dB) + per-band KILL (momentary full-cut while held). The
    // effective gain is -inf (full kill) when the kill is engaged, else the knob's dB.
    const eqBands: Array<[string, string, 0 | 1 | 2]> = [
      [DeckKeys.eqLow, DeckKeys.eqLowKill, 0],
      [DeckKeys.eqMid, DeckKeys.eqMidKill, 1],
      [DeckKeys.eqHigh, DeckKeys.eqHighKill, 2],
    ];
    let routedToStem=false
    const updateStemEq=()=>{
      const active=this.bus.get(grp,DeckKeys.stemEq)>0&&this.bus.get(grp,DeckKeys.hasStems)>0
      if(routedToStem&&!active){
        for(const k of [DeckKeys.stemGain1,DeckKeys.stemGain3,DeckKeys.stemGain0])this.bus.set(grp,k,1)
      }
      routedToStem=active
    }
    this.disconnects.push(this.bus.connect(grp,DeckKeys.stemEq,updateStemEq),this.bus.connect(grp,DeckKeys.hasStems,updateStemEq))
    for (const [knobKey, killKey, band] of eqBands) {
      const applyEq = () => {
        // a knob turned fully down is a kill too (Mixxx: the isolator's 0 is silence)
        const knob = this.bus.get(grp, knobKey);
        const killed = this.bus.get(grp, killKey) > 0.5 || knob <= 0.001;
        if(this.bus.get(grp,DeckKeys.stemEq)>0&&this.bus.get(grp,DeckKeys.hasStems)>0){
          g.setEq(band,0,false)
          this.bus.set(grp,[DeckKeys.stemGain1,DeckKeys.stemGain3,DeckKeys.stemGain0][band]!,killed?0:Math.min(1,knob))
        }else g.setEq(band, eqKnobToDb(knob), killed);
      };
      applyEq();
      this.disconnects.push(this.bus.connect(grp, knobKey, applyEq));
      this.disconnects.push(this.bus.connect(grp, killKey, applyEq),this.bus.connect(grp,DeckKeys.stemEq,applyEq),this.bus.connect(grp,DeckKeys.hasStems,applyEq));
    }

    // crossfader: recompute this deck's contribution gain whenever crossfader,
    // curve, reverse, or this deck's orientation changes.
    const recomputeXfader = () => {
      const orientation = orientationFromValue(this.bus.get(grp, DeckKeys.orientation));
      const gain = crossfaderGainForChannel(
        orientation,
        this.bus.get(MASTER, MasterKeys.crossfader),
        this.bus.get(MASTER, MasterKeys.crossfaderCurve),
        this.bus.get(MASTER, MasterKeys.crossfaderReverse) > 0.5,
      );
      setParam(g.crossfader.gain, gain);
    };
    recomputeXfader();
    for (const [grp2, key] of [
      [MASTER, MasterKeys.crossfader],
      [MASTER, MasterKeys.crossfaderCurve],
      [MASTER, MasterKeys.crossfaderReverse],
      [grp, DeckKeys.orientation],
    ] as const) {
      this.disconnects.push(this.bus.connect(grp2, key, recomputeXfader));
    }

    // PFL gate: 0/1 from the deck's pfl (cue) control → headphone bus.
    const setPfl = (v: number) => setParam(g.pflGate.gain, v > 0.5 ? 1 : 0);
    setPfl(this.bus.get(grp, DeckKeys.pfl));
    this.disconnects.push(this.bus.connect(grp, DeckKeys.pfl, setPfl));
  }

  /** The output bus nodes, for the multi-device routing layer. Null until started. */
  routeSend(node:AudioNode,unit:number,on:boolean){const fx=this.effectUnits[unit-1];if(!fx)throw Error("Start audio first");if(on)node.connect(fx.input);else node.disconnect(fx.input)}
  getBuses(): BusNodes | null {
    return this.buses;
  }

  /** List available output devices (for the routing UI). */
  async listOutputDevices(): Promise<OutputDevice[]> {
    // Channel pairs 3-4, 5-6, ... of a multi-output default device come first.
    return [...(this.router?.channelPairs() ?? []), ...(await AudioOutputRouter.listOutputs())];
  }

  /** Route a bus (master/booth/headphone) to a device id ('default' = ctx device). */
  async setOutputDevice(bus: BusType, deviceId: string): Promise<void> {
    await this.router?.setDevice(bus, deviceId);
  }

  /** The device currently assigned to a bus. */
  getOutputDevice(bus: BusType): string {
    return this.router?.getDevice(bus) ?? 'default';
  }

  /** Current play position of a deck in source frames (from the bus). */
  private positionFrames(d: number): number {
    const g = deckGroup(d + 1);
    return this.bus.get(g, DeckKeys.playPosition) * this.bus.get(g, DeckKeys.trackSamples);
  }

  /**
   * Snap a frame to the deck's beat grid when quantize is on for that deck.
   * Returns the frame unchanged if quantize is off or there's no valid grid.
   */
  private quantizeFrame(d: number, frame: number): number {
    const g = deckGroup(d + 1);
    if (this.bus.get(g, DeckKeys.quantize) <= 0.5) {
      return frame;
    }
    const bpm = this.bus.get(g, DeckKeys.fileBpm);
    const fbf = this.bus.get(g, DeckKeys.firstBeatFrame);
    const grid = makeGrid(bpm, fbf >= 0 ? fbf : 0, this.bus.get(g, DeckKeys.trackSampleRate) || this.audioContext?.sampleRate || 48000);
    const map = this.beatMaps[d];
    if (map && map.length > 1) {
      const b = nearestBeat(map, frame);
      const len = this.bus.get(g, DeckKeys.trackSamples);
      return b < 0 || (len > 0 && b >= len) ? frame : b;
    }
    if (!grid) return frame;
    // The nearest beat can lie before the track start (or past its end): keep it inside
    // the track, else a cue near 0 snaps to a negative frame and is lost.
    const snapped = nearestBeatFrame(grid, frame);
    const len = this.bus.get(g, DeckKeys.trackSamples);
    return snapped < 0 || (len > 0 && snapped >= len) ? frame : snapped;
  }

  /** Seek a deck to an absolute source frame (and reflect it on the bus). */
  private seekFrames(d: number, frame: number): void {
    if (!this.node) {
      return;
    }
    this.node.port.postMessage({ type: 'seek', deck: d, frame } satisfies EngineMessage);
    const g = deckGroup(d + 1);
    const frames = this.bus.get(g, DeckKeys.trackSamples);
    if (frames > 0) {
      this.internalPos = true;
      try {
        this.bus.set(g, DeckKeys.playPosition, frame / frames);
      } finally {
        this.internalPos = false;
      }
    }
  }

  /** Per-deck variable-tempo beat maps (null = constant grid). */
  private beatMaps: Array<Float64Array | null> = [];

  /**
   * Give a deck its analyzed downbeats. A track whose bar lengths vary (live drums, old
   * recordings) gets a bar-resolution beat map, and quantize, beat loops, beat jumps and
   * loop moves then follow its local tempo instead of drifting on a constant grid.
   * Returns whether the track was judged variable-tempo.
   */
  setBeatMap(d: number, downbeats: ArrayLike<number> | null): boolean {
    const variable = !!downbeats && isVariableTempo(downbeats);
    this.beatMaps[d] = variable ? beatsFromDownbeats(downbeats!) : null;
    this.bus.set(deckGroup(d + 1), DeckKeys.variableTempo, variable ? 1 : 0);
    return variable;
  }

  /** True while the engine itself writes playposition (so it is not taken as a seek). */
  private internalPos = false;

  /**
   * Set a deck's direct rate-ratio override (used by sync / smart fader to reach
   * ratios beyond the slider range). A ratio of exactly 1.0 releases the override
   * back to slider control.
   */
  private setRateRatioOverride(deckIndex: number, ratio: number): void {
    const g = deckGroup(deckIndex + 1);
    this.bus.set(g, DeckKeys.rateRatioOverride, ratio === 1 ? 0 : ratio);
  }

  /**
   * Install the per-deck QuickEffect (default Filter). The unit sits between the
   * EQ and the volume fader; when enabled it's spliced into the graph and the
   * super knob drives its metaknob (the Filter trick: one knob = LPF↔HPF).
   */
  private installQuickEffect(d: number, ctx: AudioContext, g: string): void {
    const graph = this.deckGraphs[d]!;
    const unit = new EffectUnit(ctx);
    unit.loadEffect(0, 'filter');
    unit.setMix(1); // QuickEffect is fully wet (it's an insert)
    this.quickEffects[d] = unit;

    const setEnabled = (on: boolean) => {
      try {
        graph.quickFxIn.disconnect();
      } catch {
        /* not connected */
      }
      if (on) {
        graph.quickFxIn.connect(unit.input);
        unit.output.connect(graph.volume);
      } else {
        graph.quickFxIn.connect(graph.volume); // bypass
      }
    };

    // Initial state from the (persisted) controls.
    unit.setMeta(this.bus.get(g, DeckKeys.quickEffectSuper));
    setEnabled(this.bus.get(g, DeckKeys.quickEffectEnabled) > 0.5);

    this.disconnects.push(
      this.bus.connect(g, DeckKeys.quickEffectSuper, (v) => unit.setMeta(v)),
      this.bus.connect(g, DeckKeys.quickEffectEnabled, (v) => setEnabled(v > 0.5)),
    );
  }

  /**
   * Install the effect rack: NUM_EFFECT_UNITS send/return units. Each deck's post-fader
   * signal taps into a unit when that unit's group_[ChannelD]_enable is set; the unit's
   * wet output returns to master. super1/mix/params are bus-wired by EffectUnitControl.
   * This is what makes the FX section of real controller mappings do something.
   */
  private installEffectRack(ctx: AudioContext, masterIn: AudioNode): void {
    // Send/return: a routed deck feeds the unit post-fader; the unit returns ONLY the wet
    // signal and the deck's direct path keeps the dry part (product of each routed unit's
    // dry level), so routing at mix 0 is transparent and mix 1 is fully wet.
    const routed = (u: number, d: number) => this.bus.get(effectUnit(u), effectGroupEnableKey(deckGroup(d + 1))) > 0.5;
    const updateDry = () => {
      for (let d = 0; d < this.numDecks; d++) {
        let dry = 1;
        this.effectUnits.forEach((fx, i) => {
          if (routed(i + 1, d)) dry *= fx.dryLevel();
        });
        this.deckGraphs[d]!.fxDry.gain.setTargetAtTime(dry, ctx.currentTime, 0.01);
      }
    };
    for (let u = 1; u <= NUM_EFFECT_UNITS; u++) {
      const fx = new EffectUnit(ctx, { sendReturn: true });
      fx.output.connect(masterIn); // wet return → master
      this.effectUnits.push(fx);
      // Bus-wire super1/mix/params/effect-selection.
      this.effectUnitControls.push(new EffectUnitControl({ bus: this.bus, unit: u, fx }));

      // Per-deck routing: tap deck d's post-fader output into this unit on group_enable.
      const ug = effectUnit(u);
      for (let d = 0; d < this.numDecks; d++) {
        const tap = this.deckGraphs[d]!.crossfader; // post-fader, pre-master
        const key = effectGroupEnableKey(deckGroup(d + 1));
        const route = (on: boolean) => {
          try {
            tap.disconnect(fx.input);
          } catch {
            /* wasn't connected */
          }
          if (on) tap.connect(fx.input);
        };
        route(this.bus.get(ug, key) > 0.5);
        this.disconnects.push(
          this.bus.connect(ug, key, (v) => {
            route(v > 0.5);
            updateDry();
          }),
        );
      }
      // after EffectUnitControl applied the mix
      this.disconnects.push(this.bus.connect(ug, EffectUnitKeys.mix, () => updateDry()));
    }
    updateDry();
    // Tempo-synced effects follow the routed music: the first routed deck that is playing
    // (else the first routed deck).
    this.fxTempoTimer = setInterval(() => {
      this.effectUnits.forEach((fx, i) => {
        let bpm = 0;
        for (let d = 0; d < this.numDecks && !bpm; d++) {
          const g = deckGroup(d + 1);
          if (routed(i + 1, d) && this.bus.get(g, DeckKeys.play) > 0.5) bpm = this.bus.get(g, DeckKeys.bpm);
        }
        for (let d = 0; d < this.numDecks && !bpm; d++) {
          if (routed(i + 1, d)) bpm = this.bus.get(deckGroup(d + 1), DeckKeys.bpm) || this.bus.get(deckGroup(d + 1), DeckKeys.fileBpm);
        }
        if (bpm > 0) fx.setTempo(bpm);
      });
    }, 200);
  }

  /**
   * Stem FX: the worklet routes the chosen stem out of the deck mix onto output 2d+1; it
   * goes through its own effect insert and rejoins the deck before the EQ, so the effect
   * hits that stem only (Serato / VirtualDJ Stem FX).
   */
  private installStemFx(d: number, ctx: AudioContext, node: AudioWorkletNode, g: DeckGraphNodes): void {
    const grp = deckGroup(d + 1);
    const unit = new EffectUnit(ctx);
    node.connect(unit.input, d * 2 + 1, 0);
    unit.output.connect(g.input);
    this.stemFxUnits.push(unit);
    const load = () => {
      const id = EFFECT_CATALOG[Math.round(this.bus.get(grp, DeckKeys.stemFxEffect))] ?? 'echo';
      unit.loadEffect(0, id);
      unit.setMeta(this.bus.get(grp, DeckKeys.stemFxAmount));
    };
    load();
    unit.setMix(this.bus.get(grp, DeckKeys.stemFxMix));
    this.disconnects.push(
      this.bus.connect(grp, DeckKeys.stemFxEffect, load),
      this.bus.connect(grp, DeckKeys.stemFxAmount, (v) => unit.setMeta(v)),
      this.bus.connect(grp, DeckKeys.stemFxMix, (v) => unit.setMix(v)),
    );
  }

  /** Install the per-deck EngineControl stack (cue + loop). */
  private installDeckControls(d: number, sampleRate: number): void {
    const g = deckGroup(d + 1);
    // Mixxx semantics: WRITING playposition (0..1) from outside the engine seeks there
    // (controllers, the MCP server, the slicer). The worklet's own position updates go
    // straight to shared memory and never trigger this.
    this.disconnects.push(
      this.bus.connect(g, DeckKeys.playPosition, (v) => {
        // only a real write is a seek: not the engine's own publish echoing back via the SAB
        if (this.internalPos || this.bus.syncingFromSab || !this.node) return;
        const frames = this.bus.get(g, DeckKeys.trackSamples);
        if (frames > 0) this.node.port.postMessage({ type: 'seek', deck: d, frame: Math.max(0, Math.min(1, v)) * frames } satisfies EngineMessage);
      }),
    );
    const node = this.node!;
    const cue = new CueControl({
      bus: this.bus,
      group: g,
      positionFrames: () => this.positionFrames(d),
      seekFrames: (frame) => this.seekFrames(d, frame),
      stop: () => this.bus.set(g, DeckKeys.play, 0),
      play: () => this.bus.set(g, DeckKeys.play, 1),
      isPlaying: () => this.bus.get(g, DeckKeys.play) > 0.5,
      isScratching: () => this.bus.get(g, DeckKeys.scratching) > 0.5,
      quantize: (frame) => this.quantizeFrame(d, frame),
      setLoop: (start, end, enabled) => loop.setRegion(start, end, enabled),
      framesPerBeat: () => {
        const bpm = this.bus.get(g, DeckKeys.fileBpm);
        return bpm > 0 ? (60 / bpm) * sampleRate : 0;
      },
    });
    const loop = new LoopControl({
      bus: this.bus,
      group: g,
      sampleRate,
      positionFrames: () => this.positionFrames(d),
      trackFrames: () => this.bus.get(g, DeckKeys.trackSamples),
      seekFrames: (frame) => this.seekFrames(d, frame),
      stop: () => this.bus.set(g, DeckKeys.play, 0),
      applyLoop: (start, end, enabled) =>
        node.port.postMessage({
          type: 'setLoop',
          deck: d,
          start,
          end,
          enabled,
        } satisfies EngineMessage),
      enableLoop: (enabled) =>
        node.port.postMessage({ type: 'loopEnable', deck: d, enabled } satisfies EngineMessage),
      quantize: (frame) => this.quantizeFrame(d, frame),
      beatMap: () => this.beatMaps[d] ?? null,
    });
    this.cueControls.push(cue);
    this.loopControls.push(loop);
  }

  /** Load a decoded track into a deck (ships sample data to the worklet via SAB). */
  progressive(deck:number,buffer:SharedArrayBuffer,rate:number){
    this.node?.port.postMessage({type:"progressive",deck,buffer,rate} satisfies EngineMessage)
    const g=deckGroup(deck+1);for(const key of [DeckKeys.stemGain0,DeckKeys.stemGain1,DeckKeys.stemGain2,DeckKeys.stemGain3])this.bus.set(g,key,1)
  }
  loadTrack(d: number, track: DecodedTrack): void {
    if (!this.node) {
      throw new Error('Engine not started');
    }
    const msg: EngineMessage = {
      type: 'loadTrack',
      deck: d,
      sampleBuffer: track.sampleBuffer,
      channels: track.channels,
      frames: track.frames,
      trackSampleRate: track.sampleRate,
    };
    this.node.port.postMessage(msg);
    // Reflect file-derived controls on the bus (UI reads these).
    const g = deckGroup(d + 1);
    // A normal track clears stem mode (the worklet's loadTrack clears the deck's stem
    // resamplers); reflect it so the UI hides stem controls + coloring when a non-stem
    // track replaces a stem one on the same deck.
    this.bus.set(g, DeckKeys.hasStems, 0);
    this.bus.set(g, DeckKeys.duration, track.frames / track.sampleRate);
    this.bus.set(g, DeckKeys.trackSamples, track.frames);
    this.bus.set(g, DeckKeys.trackLoaded, 1);
    // New track: clear the previous track's hotcues/saved loops/markers/loop, and
    // default the cue point to the track start so CUE always has a target (CDJ
    // behavior). Stored cues are re-applied by the app after load.
    this.resetTrackCues(d);
    this.bus.set(g, DeckKeys.playPosition, 0);
    if (track.bpm) {
      this.bus.set(g, DeckKeys.fileBpm, track.bpm);
    }
  }

  /**
   * Load 4 stems onto a deck as a stem deck (independently mixable for mashups).
   * `stems` are the decoded drums/bass/other/vocals in NI-Stems order; `meta` carries
   * the original track's bpm/grid (the stems share it).
   */
  loadStems(d: number, stems: DecodedTrack[], meta?: { bpm?: number }): void {
    if (!this.node) {
      throw new Error('Engine not started');
    }
    if (stems.length === 0) return;
    const first = stems[0]!;
    const msg: EngineMessage = {
      type: 'loadStems',
      deck: d,
      stems: stems.map((s) => ({
        sampleBuffer: s.sampleBuffer,
        channels: s.channels,
        frames: s.frames,
      })),
      trackSampleRate: first.sampleRate,
    };
    this.node.port.postMessage(msg);
    const g = deckGroup(d + 1);
    this.bus.set(g, DeckKeys.duration, first.frames / first.sampleRate);
    this.bus.set(g, DeckKeys.trackSamples, first.frames);
    this.bus.set(g, DeckKeys.trackLoaded, 1);
    this.bus.set(g, DeckKeys.hasStems, 1);
    this.resetTrackCues(d);
    this.bus.set(g, DeckKeys.playPosition, 0);
    // reset stem gains to full on load
    this.bus.set(g, DeckKeys.stemGain0, 1);
    this.bus.set(g, DeckKeys.stemGain1, 1);
    this.bus.set(g, DeckKeys.stemGain2, 1);
    this.bus.set(g, DeckKeys.stemGain3, 1);
    if (meta?.bpm) this.bus.set(g, DeckKeys.fileBpm, meta.bpm);
  }

  private resetTrackCues(d: number): void {
    const g = deckGroup(d + 1);
    CueControl.resetForLoad(this.bus, g);
    // The previous track's tempo/grid must not linger on a track with no stored BPM
    // (a grid edit would otherwise be saved against the old values). The loader sets
    // the new track's stored/analyzed values right after.
    this.bus.set(g, DeckKeys.fileBpm, 0);
    this.bus.set(g, DeckKeys.firstBeatFrame, -1);
    this.beatMaps[d] = null;
    this.bus.set(g, DeckKeys.variableTempo, 0);
    this.loopControls[d]?.setRegion(-1, -1, false);
  }

  /** Eject a deck. */
  eject(d: number): void {
    this.node?.port.postMessage({ type: 'eject', deck: d } satisfies EngineMessage);
    const g = deckGroup(d + 1);
    this.bus.set(g, DeckKeys.play, 0);
    this.bus.set(g, DeckKeys.trackLoaded, 0);
    this.bus.set(g, DeckKeys.hasStems, 0);
  }

  /** Seek a deck to a 0..1 fraction. */
  seekFraction(d: number, fraction: number): void {
    if (!this.node) {
      return;
    }
    const frames = this.bus.get(deckGroup(d + 1), DeckKeys.trackSamples);
    this.node.port.postMessage({
      type: 'seek',
      deck: d,
      frame: this.quantizeFrame(d, fraction * frames),
      snap: this.bus.get(deckGroup(d + 1), DeckKeys.quantize) > 0.5,
    } satisfies EngineMessage);
  }

  private onWorkletMessage(msg: WorkletMessage): void {
    if (msg.type === 'trackEnded') {
      // The worklet already set play=0 in the SAB; reflect it on the bus so the UI updates.
      this.bus.set(deckGroup(msg.deck + 1), DeckKeys.play, 0);
    }
  }

  async dispose(): Promise<void> {
    for (const off of this.disconnects) {
      off();
    }
    for (const c of this.cueControls) {
      c.dispose();
    }
    for (const l of this.loopControls) {
      l.dispose();
    }
    this.smartFader?.dispose();
    this.smartFader = null;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    this.syncController?.dispose();
    this.syncController = null;
    this.rateControl?.dispose();
    this.rateControl = null;
    for (const fx of this.quickEffects) {
      fx.dispose();
    }
    this.quickEffects = [];
    for (const c of this.effectUnitControls) {
      c.dispose();
    }
    this.effectUnitControls = [];
    for (const fx of this.effectUnits) {
      fx.dispose();
    }
    this.effectUnits = [];
    this.cueControls = [];
    this.loopControls = [];
    this.disconnects = [];
    this.deckGraphs = [];
    this.router?.dispose();
    this.router = null;
    this.busesDispose?.();
    this.busesDispose = null;
    this.buses = null;
    if (this.fxTempoTimer) clearInterval(this.fxTempoTimer);
    this.fxTempoTimer = null;
    for (const u of this.stemFxUnits) u.dispose();
    this.stemFxUnits = [];
    this.inputs?.dispose();
    this.samplers?.dispose();
    this.samplers = null;
    this.inputs = null;
    this.masterMeter?.disconnect();
    this.masterMeter?.port.close();
    this.masterMeter = null;
    this.node?.port.close();
    this.node = null;
    if (this.ctx) {
      await this.ctx.close();
      this.ctx = null;
    }
  }
}
