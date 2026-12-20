/**
 * InputManager: microphone + auxiliary line inputs (Mixxx [MicrophoneN] / [AuxiliaryN]).
 *
 * Each input: getUserMedia (no echo cancel / noise suppression / AGC: this is a DJ mic and
 * line-level audio, not a call) → pregain → on-air gate (mic talkover / aux main_mix) ×
 * volume → the master sum (NOT the ducked music bus), plus a pre-gate PFL tap so the DJ can
 * check a mic in the headphones before going on air.
 *
 * Talkover ducking (Mixxx [Master] talkover_ducking + duckStrength): the music bus gain
 * drops to (1 - strength) while a mic is on air: in AUTO mode only while the mic is actually
 * heard (level above a threshold, held ~0.5s), in MANUAL mode whenever talkover is on.
 */

import {
  MASTER,
  MasterKeys,
  InputKeys,
  NUM_MICROPHONES,
  NUM_AUXILIARIES,
  microphone,
  auxiliary,
  type ControlBus,
  type Group,
} from '@dj/control-bus';
import type { BusNodes } from './mix-buses.js';

export interface InputDevice {
  deviceId: string;
  label: string;
}

interface InputSlot {
  group: Group;
  isMic: boolean;
  deviceId: string | null;
  stream: MediaStream | null;
  source: MediaStreamAudioSourceNode | null;
  pregain: GainNode;
  gate: GainNode;
  pflGate: GainNode;
  analyser: AnalyserNode;
  buf: Float32Array<ArrayBuffer>;
  lastHeardMs: number;
}

const RAMP = 0.02;
/** Mic level (RMS) above which AUTO ducking considers the DJ to be talking. */
export const DUCK_THRESHOLD = 0.02;
const DUCK_HOLD_MS = 500;

/** Pure ducking decision (testable): the music gain to apply. */
export function duckGain(
  mode: number,
  strength: number,
  micsOnAir: number,
  micsHeard: number,
): number {
  const s = Math.max(0, Math.min(1, strength));
  if (mode === 2 && micsOnAir > 0) return 1 - s;
  if (mode === 1 && micsHeard > 0) return 1 - s;
  return 1;
}

export function rms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
  return Math.sqrt(sum / (buf.length || 1));
}

export class InputManager {
  private readonly slots: InputSlot[] = [];
  private readonly offs: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ctx: AudioContext,
    private readonly bus: ControlBus,
    private readonly buses: BusNodes,
  ) {
    const groups = [
      ...Array.from({ length: NUM_MICROPHONES }, (_, i) => ({ g: microphone(i + 1), mic: true })),
      ...Array.from({ length: NUM_AUXILIARIES }, (_, i) => ({ g: auxiliary(i + 1), mic: false })),
    ];
    for (const { g, mic } of groups) {
      const pregain = new GainNode(ctx, { gain: bus.get(g, InputKeys.pregain) });
      const gate = new GainNode(ctx, { gain: 0 });
      const pflGate = new GainNode(ctx, { gain: 0 });
      const analyser = new AnalyserNode(ctx, { fftSize: 1024 });
      pregain.connect(gate).connect(buses.masterIn);
      pregain.connect(pflGate).connect(buses.pflIn);
      pregain.connect(analyser);
      const slot: InputSlot = {
        group: g,
        isMic: mic,
        deviceId: null,
        stream: null,
        source: null,
        pregain,
        gate,
        pflGate,
        analyser,
        buf: new Float32Array(analyser.fftSize),
        lastHeardMs: 0,
      };
      this.slots.push(slot);
      const onAirKey = mic ? InputKeys.talkover : InputKeys.mainMix;
      const applyGate = () => {
        const on = bus.get(g, onAirKey) > 0.5 ? bus.get(g, InputKeys.volume) : 0;
        gate.gain.setTargetAtTime(on, ctx.currentTime, RAMP);
      };
      applyGate();
      this.offs.push(
        bus.connect(g, onAirKey, applyGate),
        bus.connect(g, InputKeys.volume, applyGate),
        bus.connect(g, InputKeys.pregain, (v) => pregain.gain.setTargetAtTime(v, ctx.currentTime, RAMP)),
        bus.connect(g, InputKeys.pfl, (v) => pflGate.gain.setTargetAtTime(v > 0.5 ? 1 : 0, ctx.currentTime, RAMP)),
      );
    }
    // ~50Hz: meters + auto-duck detection (cheap: one RMS per active input).
    this.timer = setInterval(() => this.tick(), 20);
  }

  static async listInputs(): Promise<InputDevice[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput')
      .map((d) => ({ deviceId: d.deviceId, label: d.label || 'Unknown input' }));
  }

  tap(group:Group,monitor=false){const s=this.slots.find(x=>x.group===group);return monitor?s?.pregain:s?.gate}
  groups(): Array<{ group: Group; isMic: boolean; deviceId: string | null }> {
    return this.slots.map((s) => ({ group: s.group, isMic: s.isMic, deviceId: s.deviceId }));
  }

  /** Assign an input device to a mic/aux channel (null = none). */
  async setDevice(group: Group, deviceId: string | null): Promise<void> {
    const s = this.slots.find((x) => x.group === group);
    if (!s) throw new Error(`no input channel ${group}`);
    s.source?.disconnect();
    for (const t of s.stream?.getTracks() ?? []) t.stop();
    s.source = null;
    s.stream = null;
    s.deviceId = null;
    this.bus.set(group, InputKeys.inputConfigured, 0);
    if (!deviceId) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId === 'default' ? undefined : { exact: deviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
      },
    });
    s.stream = stream;
    s.source = this.ctx.createMediaStreamSource(stream);
    s.source.connect(s.pregain);
    s.deviceId = deviceId;
    this.bus.set(group, InputKeys.inputConfigured, 1);
  }

  private tick(): void {
    const now = performance.now();
    let onAir = 0;
    let heard = 0;
    for (const s of this.slots) {
      if (!s.source) {
        this.bus.set(s.group, InputKeys.vuMeter, 0);
        continue;
      }
      s.analyser.getFloatTimeDomainData(s.buf);
      const level = rms(s.buf);
      let peak = 0;
      for (let i = 0; i < s.buf.length; i++) peak = Math.max(peak, Math.abs(s.buf[i]!));
      this.bus.set(s.group, InputKeys.vuMeter, Math.min(1, level * 3));
      this.bus.set(s.group, InputKeys.peakIndicator, peak >= 0.99 ? 1 : 0);
      if (s.isMic && this.bus.get(s.group, InputKeys.talkover) > 0.5) {
        onAir++;
        if (level > DUCK_THRESHOLD) s.lastHeardMs = now;
        if (now - s.lastHeardMs < DUCK_HOLD_MS) heard++;
      }
    }
    const g = duckGain(
      this.bus.get(MASTER, MasterKeys.talkoverDucking),
      this.bus.get(MASTER, MasterKeys.duckStrength),
      onAir,
      heard,
    );
    const p = this.buses.musicIn.gain;
    if (Math.abs(p.value - g) > 0.001) p.setTargetAtTime(g, this.ctx.currentTime, g < 1 ? 0.03 : 0.25);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const off of this.offs) off();
    for (const s of this.slots) {
      s.source?.disconnect();
      for (const t of s.stream?.getTracks() ?? []) t.stop();
      for (const n of [s.pregain, s.gate, s.pflGate, s.analyser]) n.disconnect();
    }
    this.slots.length = 0;
  }
}
