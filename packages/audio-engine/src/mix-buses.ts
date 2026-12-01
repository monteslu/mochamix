/**
 * MixBuses — the master / booth / headphone(PFL) output buses (Mixxx
 * EngineMixer bus model, 04-audio-engine.md §3: m_main / m_booth / m_head).
 * Following Mixxx's proven lead: ONE engine clock produces several labeled bus
 * outputs; a routing layer (audio-output.ts) then sends each bus to a chosen
 * device. The engine does not know about devices.
 *
 * Each deck strip feeds TWO points:
 *   - the crossfader (→ master), as today
 *   - the PFL bus (pre-fader tap), gated by the deck's `pfl` control
 *
 * Buses (Web Audio GainNodes, all native — no JS DSP):
 *   master  = sum of deck crossfader outputs        → master gain
 *   booth   = same master signal                    → booth gain (independent)
 *   head    = headphone monitor = mix(master, PFL) per headMix + headphone gain
 *
 * Master balance (Mixxx [Master],balance, -1..1) attenuates one side of the master
 * bus. Split cue (Mixxx [Master],headSplit) turns the headphones into mono master in
 * the RIGHT ear and mono PFL in the LEFT ear (Mixxx's channel assignment), ignoring
 * headMix while engaged.
 */

import { MASTER, MasterKeys, type ControlBus } from '@dj/control-bus';

export type BusType = 'master' | 'booth' | 'headphone';

export interface BusNodes {
  /** Decks + effect returns connect here: the MUSIC, which talkover ducking lowers. */
  musicIn: GainNode;
  /** Mics / aux connect here: the main mix sum (not ducked). */
  masterIn: GainNode;
  /** Decks connect their pre-fader PFL tap here (gated by pfl). */
  pflIn: GainNode;
  /** Final per-bus output nodes — what the routing layer connects to a device. */
  master: AudioNode;
  booth: AudioNode;
  headphone: AudioNode;
}

const RAMP = 0.012;

/**
 * Headphone-mix gains: equal-power crossfade between the main mix and the PFL/cue
 * mix. `mix` ∈ [-1, 1] (Mixxx headMix): -1 = full main, +1 = full PFL. Pure +
 * testable.
 */
export function balanceGains(balance: number): { left: number; right: number } {
  const b = Math.max(-1, Math.min(1, balance));
  return { left: b > 0 ? 1 - b : 1, right: b < 0 ? 1 + b : 1 };
}

export function headMixGains(mix: number): { main: number; pfl: number } {
  const t = (Math.max(-1, Math.min(1, mix)) + 1) / 2; // 0 = main, 1 = pfl
  return { main: Math.cos((t * Math.PI) / 2), pfl: Math.sin((t * Math.PI) / 2) };
}

/**
 * Build the bus graph for a context. Returns the bus output nodes + the input
 * nodes decks connect to. Subscribes to the master/booth/head gain + headMix
 * controls and drives them.
 */
export function createMixBuses(ctx: BaseAudioContext, bus: ControlBus): {
  nodes: BusNodes;
  dispose: () => void;
} {
  const masterIn = new GainNode(ctx, { gain: 1 });
  // musicIn.gain IS the duck: InputManager lowers it while a mic talks over the music.
  const musicIn = new GainNode(ctx, { gain: 1 });
  musicIn.connect(masterIn);
  const pflIn = new GainNode(ctx, { gain: 1 });

  // Master bus: masterIn -> balance (split L/R gains, merge) -> master gain.
  const master = new GainNode(ctx, { gain: bus.get(MASTER, MasterKeys.gain) });
  const balSplit = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
  const balMerge = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
  const balL = new GainNode(ctx, { gain: 1 });
  const balR = new GainNode(ctx, { gain: 1 });
  masterIn.connect(balSplit);
  balSplit.connect(balL, 0).connect(balMerge, 0, 0);
  balSplit.connect(balR, 1).connect(balMerge, 0, 1);
  // Output delay compensation (ms → DelayNode) on each bus, after its gain: lets a DJ
  // line the booth/headphones up with a PA that is delayed elsewhere (Mixxx output delay).
  const MAX_DELAY_S = 0.5;
  balMerge.connect(master);

  // Booth bus: the master mix at an independent gain.
  const booth = new GainNode(ctx, { gain: bus.get(MASTER, MasterKeys.boothGain) });
  masterIn.connect(booth);

  // Headphone bus: headMix crossfades master vs PFL, then the headphone gain.
  // headMix ∈ [-1, 1]: -1 = full main, +1 = full PFL (Mixxx convention).
  const headMasterGain = new GainNode(ctx, { gain: 0 });
  const headPflGain = new GainNode(ctx, { gain: 1 });
  const headphone = new GainNode(ctx, { gain: bus.get(MASTER, MasterKeys.headGain) });
  const headNormal = new GainNode(ctx, { gain: 1 });
  masterIn.connect(headMasterGain).connect(headNormal);
  pflIn.connect(headPflGain).connect(headNormal);
  headNormal.connect(headphone);
  // Split-cue path: mono PFL -> left, mono master -> right.
  const mono = () => new GainNode(ctx, { gain: 1, channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  const splitPfl = mono();
  const splitMain = mono();
  const splitMerge = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
  const headSplitGain = new GainNode(ctx, { gain: 0 });
  pflIn.connect(splitPfl).connect(splitMerge, 0, 0);
  masterIn.connect(splitMain).connect(splitMerge, 0, 1);
  splitMerge.connect(headSplitGain).connect(headphone);

  const now = () => ctx.currentTime;
  const setHeadMix = (mix: number) => {
    const { main, pfl } = headMixGains(mix);
    headMasterGain.gain.setTargetAtTime(main, now(), RAMP / 3);
    headPflGain.gain.setTargetAtTime(pfl, now(), RAMP / 3);
  };
  setHeadMix(bus.get(MASTER, MasterKeys.headMix));
  const setSplit = (on: number) => {
    const split = on > 0.5;
    headNormal.gain.setTargetAtTime(split ? 0 : 1, now(), RAMP / 3);
    headSplitGain.gain.setTargetAtTime(split ? 1 : 0, now(), RAMP / 3);
  };
  setSplit(bus.get(MASTER, MasterKeys.headSplit));
  const setBalance = (v: number) => {
    const { left, right } = balanceGains(v);
    balL.gain.setTargetAtTime(left, now(), RAMP / 3);
    balR.gain.setTargetAtTime(right, now(), RAMP / 3);
  };
  setBalance(bus.get(MASTER, MasterKeys.balance));

  const offs = [
    bus.connect(MASTER, MasterKeys.gain, (v) =>
      master.gain.setTargetAtTime(v, now(), RAMP / 3),
    ),
    bus.connect(MASTER, MasterKeys.boothGain, (v) =>
      booth.gain.setTargetAtTime(v, now(), RAMP / 3),
    ),
    bus.connect(MASTER, MasterKeys.headGain, (v) =>
      headphone.gain.setTargetAtTime(v, now(), RAMP / 3),
    ),
    // headVolume is Mixxx's alias for headGain — drive the same headphone gain.
    bus.connect(MASTER, MasterKeys.headVolume, (v) =>
      headphone.gain.setTargetAtTime(v, now(), RAMP / 3),
    ),
    bus.connect(MASTER, MasterKeys.headMix, setHeadMix),
    bus.connect(MASTER, MasterKeys.headSplit, setSplit),
    bus.connect(MASTER, MasterKeys.balance, setBalance),
  ];

  // The bus OUTPUT nodes the router connects are the delays (gain → delay → device).
  const masterOut = new DelayNode(ctx, { maxDelayTime: MAX_DELAY_S });
  const boothOut = new DelayNode(ctx, { maxDelayTime: MAX_DELAY_S });
  const headOut = new DelayNode(ctx, { maxDelayTime: MAX_DELAY_S });
  master.connect(masterOut);
  booth.connect(boothOut);
  headphone.connect(headOut);
  const setDelay = (d: DelayNode) => (ms: number) =>
    d.delayTime.setValueAtTime(Math.max(0, Math.min(MAX_DELAY_S * 1000, ms)) / 1000, now());
  const delays: Array<[string, DelayNode]> = [
    [MasterKeys.delay, masterOut],
    [MasterKeys.boothDelay, boothOut],
    [MasterKeys.headDelay, headOut],
  ];
  for (const [k, d] of delays) {
    setDelay(d)(bus.get(MASTER, k));
    offs.push(bus.connect(MASTER, k, setDelay(d)));
  }

  return {
    nodes: { musicIn, masterIn, pflIn, master: masterOut, booth: boothOut, headphone: headOut },
    dispose: () => {
      for (const off of offs) off();
      for (const n of [musicIn, masterIn, pflIn, master, booth, headphone, headMasterGain, headPflGain, balSplit, balMerge, balL, balR, headNormal, splitPfl, splitMain, splitMerge, headSplitGain, masterOut, boothOut, headOut]) {
        n.disconnect();
      }
    },
  };
}
