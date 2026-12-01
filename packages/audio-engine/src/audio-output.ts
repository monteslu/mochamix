/**
 * AudioOutputRouter — routes each engine output bus (master/booth/headphone) to a
 * user-chosen output device. Follows Mixxx's model (a device→bus assignment; the
 * engine just exposes buses) with Web Audio mechanics proven in Loukai.
 *
 * Mechanism per bus:
 *   - device 'default' (or the context's own device): connect the bus straight to
 *     `ctx.destination`.
 *   - a specific device: route the bus through a MediaStreamAudioDestinationNode →
 *     an <audio> element with setSinkId(deviceId). This keeps ONE engine clock
 *     (Mixxx's invariant) while sending each bus to a different sound card — the
 *     headphone-cue-on-a-separate-interface case.
 *
 * (Newer Chromium also supports `new AudioContext({ sinkId })`, but that needs a
 * context per device — multiple clocks. The MediaStream bridge keeps the single
 * engine clock, which is the Mixxx-faithful choice. We can switch to per-context
 * later if a bus needs its own lower-latency device.)
 */

import type { BusNodes, BusType } from './mix-buses.js';

export interface OutputDevice {
  deviceId: string;
  label: string;
}

interface BusRoute {
  /** The MediaStreamDestination feeding the <audio>, or null when on default. */
  streamDest: MediaStreamAudioDestinationNode | null;
  audioEl: HTMLAudioElement | null;
  deviceId: string;
}

/** Virtual device id for a channel pair on the DEFAULT device (multi-out DJ interfaces). */
export function channelPairId(firstChannel: number): string {
  return `default#${firstChannel + 1}-${firstChannel + 2}`;
}
/** Parse "default#3-4" → 2 (0-based first channel); null for any other id. */
export function parseChannelPair(id: string): number | null {
  const m = /^default#(\d+)-(\d+)$/.exec(id);
  if (!m) return null;
  const a = Number(m[1]) - 1;
  return a >= 0 && Number(m[2]) === a + 2 ? a : null;
}

export class AudioOutputRouter {
  private readonly routes = new Map<BusType, BusRoute>();
  /** Channel-pair routing on the default device: one N-input merger into the destination. */
  private merger: ChannelMergerNode | null = null;
  private readonly splitters = new Map<BusType, ChannelSplitterNode>();

  constructor(
    private readonly ctx: AudioContext,
    private readonly buses: BusNodes,
  ) {
    // All buses start on the default device (master already → destination in the
    // engine; we (re)assert routing here so booth/head can be assigned too).
    this.routes.set('master', { streamDest: null, audioEl: null, deviceId: 'default' });
    this.routes.set('booth', { streamDest: null, audioEl: null, deviceId: 'default' });
    this.routes.set('headphone', { streamDest: null, audioEl: null, deviceId: 'default' });
  }

  /** Enumerate available audio output devices (label-stable; id may rotate). */
  static async listOutputs(): Promise<OutputDevice[]> {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audiooutput')
      .map((d) => ({ deviceId: d.deviceId, label: d.label || 'Unknown output' }));
  }

  private busNode(bus: BusType): AudioNode {
    return bus === 'master'
      ? this.buses.master
      : bus === 'booth'
        ? this.buses.booth
        : this.buses.headphone;
  }

  /** Extra outputs the default device exposes beyond 1-2 (e.g. a 4-out DJ interface). */
  channelPairs(): Array<{ deviceId: string; label: string }> {
    const max = this.ctx.destination.maxChannelCount;
    const out: Array<{ deviceId: string; label: string }> = [];
    for (let c = 2; c + 1 < max; c += 2) {
      out.push({ deviceId: channelPairId(c), label: `System default: outputs ${c + 1}-${c + 2}` });
    }
    return out;
  }

  private ensureMerger(): ChannelMergerNode {
    if (this.merger) return this.merger;
    const dest = this.ctx.destination;
    const n = dest.maxChannelCount;
    dest.channelCount = n;
    dest.channelCountMode = 'explicit';
    // Discrete: a plain stereo connection lands on channels 1-2 (not upmixed to all).
    dest.channelInterpretation = 'discrete';
    this.merger = new ChannelMergerNode(this.ctx, { numberOfInputs: n });
    this.merger.connect(dest);
    return this.merger;
  }

  /** Currently-assigned device id for a bus. */
  getDevice(bus: BusType): string {
    return this.routes.get(bus)?.deviceId ?? 'default';
  }

  /**
   * Route a bus to a device. 'default' connects to ctx.destination; any other id
   * routes via a MediaStream → <audio sinkId>. setSinkId requires a user gesture
   * to have unlocked audio (same as starting the context).
   */
  async setDevice(bus: BusType, deviceId: string): Promise<void> {
    const route = this.routes.get(bus)!;
    const node = this.busNode(bus);

    // Tear down whatever this bus was connected to.
    try {
      node.disconnect();
    } catch {
      /* not connected */
    }
    const oldSplit = this.splitters.get(bus);
    if (oldSplit) {
      oldSplit.disconnect();
      this.splitters.delete(bus);
    }
    if (route.audioEl) {
      route.audioEl.pause();
      route.audioEl.srcObject = null;
      route.audioEl = null;
    }
    if (route.streamDest) {
      route.streamDest.disconnect();
      route.streamDest = null;
    }

    if (deviceId === 'default') {
      node.connect(this.ctx.destination);
      route.deviceId = 'default';
      return;
    }

    const pair = parseChannelPair(deviceId);
    if (pair != null) {
      if (pair + 1 >= this.ctx.destination.maxChannelCount) {
        throw new Error(`the default output has only ${this.ctx.destination.maxChannelCount} channels`);
      }
      const merger = this.ensureMerger();
      const split = new ChannelSplitterNode(this.ctx, { numberOfOutputs: 2 });
      node.connect(split);
      split.connect(merger, 0, pair);
      split.connect(merger, 1, pair + 1);
      this.splitters.set(bus, split);
      route.deviceId = deviceId;
      return;
    }

    // Bridge: bus → MediaStreamDestination → <audio sinkId=deviceId>.
    const streamDest = this.ctx.createMediaStreamDestination();
    node.connect(streamDest);
    const el = new Audio();
    el.srcObject = streamDest.stream;
    el.autoplay = true;
    // setSinkId is on HTMLMediaElement in Chromium.
    await (el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
    await el.play().catch(() => {
      /* will retry on next gesture */
    });

    route.streamDest = streamDest;
    route.audioEl = el;
    route.deviceId = deviceId;
  }

  dispose(): void {
    for (const s of this.splitters.values()) s.disconnect();
    this.splitters.clear();
    this.merger?.disconnect();
    this.merger = null;
    for (const route of this.routes.values()) {
      route.audioEl?.pause();
      if (route.audioEl) {
        route.audioEl.srcObject = null;
      }
      route.streamDest?.disconnect();
    }
    this.routes.clear();
  }
}
