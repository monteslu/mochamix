/**
 * DeckGraph — the renderer-side Web Audio node graph for one deck's channel
 * strip (the mixer portion of 04-audio-engine.md §3). The worklet produces the
 * deck's raw samples on one output; this graph applies EQ → volume → crossfader
 * gain, then sums into the master. Gains use AudioParam ramps so there's no
 * zipper noise (Mixxx ramps manually; Web Audio gives it to us).
 *
 * The control bus drives the param values; the renderer subscribes to control
 * changes and pushes them onto the AudioParams here.
 */

export interface DeckGraphNodes {
  /** Trim/pregain is applied in the worklet; this strip starts at EQ. */
  eqType: EqType;
  /** Set an EQ band (0 low, 1 mid, 2 high) to `db`, or kill it. */
  setEq: (band: 0 | 1 | 2, db: number, killed: boolean) => void;
  volume: GainNode;
  /** Crossfader contribution gain (driven by crossfader position + orientation). */
  crossfader: GainNode;
  /** QuickEffect insertion point (between EQ and volume). */
  quickFxIn: GainNode;
  /**
   * PFL gate: post-volume, pre-crossfader tap into the headphone bus. 0/1 driven
   * by the deck's `pfl` (cue) control — you monitor a deck regardless of the
   * crossfader position. Connect this to the headphone bus's pflIn.
   */
  pflGate: GainNode;
  /** The node to connect the worklet output into. */
  input: AudioNode;
  /** Dry level left on the direct path while the deck is sent to effect units. */
  fxDry: GainNode;
  /** The node that feeds the master sum (post-crossfader). */
  output: AudioNode;
  /** The node that feeds the PFL/headphone bus (post-pflGate). */
  pflOutput: AudioNode;
}

export type EqType = 'isolator' | 'shelf';

/** Crossover frequencies (Mixxx defaults). */
export const EQ_LOW_HZ = 246;
export const EQ_HIGH_HZ = 2500;
/** Butterworth Q (1/sqrt2) for Web Audio low/high-pass biquads, whose Q is in dB. */
export const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);

/**
 * Build a deck channel strip.
 *
 * EQ 'isolator' (default, Mixxx's Linkwitz-Riley isolator): the signal is split into
 * low / mid / high with 4th-order Linkwitz-Riley crossovers (two cascaded Butterworth
 * biquads, Q 0.7071) at 246 Hz and 2.5 kHz, each band has its own gain, and the bands are
 * summed. LR4 halves sum to a 2nd-order all-pass ((1+s^4)/(s^2+sqrt2 s+1)^2 =
 * (s^2-sqrt2 s+1)/(s^2+sqrt2 s+1)), so at unity the response is flat; the low band also
 * passes the 2.5 kHz all-pass to stay phase-aligned with mid+high. A kill removes the band
 * completely (gain 0).
 * EQ 'shelf': the lighter low-shelf / peak / high-shelf biquads (a kill is a deep cut).
 */
export function createDeckGraph(ctx: BaseAudioContext, eqType: EqType = 'isolator'): DeckGraphNodes {
  const input = new GainNode(ctx, { gain: 1 });
  const eqOut = new GainNode(ctx, { gain: 1 });
  // Web Audio reads low/high-pass Q in dB but all-pass Q linearly.
  const bw = (type: BiquadFilterType, f: number) =>
    new BiquadFilterNode(ctx, { type, frequency: f, Q: type === 'allpass' ? Math.SQRT1_2 : BUTTERWORTH_Q_DB });
  let setEq: DeckGraphNodes['setEq'];
  const eqNodes: AudioNode[] = [];
  if (eqType === 'isolator') {
    const chain = (...nodes: AudioNode[]) => {
      for (let i = 0; i < nodes.length - 1; i++) nodes[i]!.connect(nodes[i + 1]!);
      eqNodes.push(...nodes);
      return nodes;
    };
    const gains = [0, 1, 2].map(() => new GainNode(ctx, { gain: 1 }));
    // low: LR4 low-pass @246, then the 2.5k all-pass for phase alignment
    chain(input, bw('lowpass', EQ_LOW_HZ), bw('lowpass', EQ_LOW_HZ), bw('allpass', EQ_HIGH_HZ), gains[0]!, eqOut);
    // rest = LR4 high-pass @246, then split @2.5k into mid and high
    const rest = chain(input, bw('highpass', EQ_LOW_HZ), bw('highpass', EQ_LOW_HZ));
    const restOut = rest[rest.length - 1]!;
    chain(restOut, bw('lowpass', EQ_HIGH_HZ), bw('lowpass', EQ_HIGH_HZ), gains[1]!, eqOut);
    chain(restOut, bw('highpass', EQ_HIGH_HZ), bw('highpass', EQ_HIGH_HZ), gains[2]!, eqOut);
    setEq = (band, db, killed) => {
      const g = killed ? 0 : Math.pow(10, db / 20);
      gains[band]!.gain.setTargetAtTime(g, ctx.currentTime, 0.004);
    };
  } else {
    const bands = [
      new BiquadFilterNode(ctx, { type: 'lowshelf', frequency: EQ_LOW_HZ, gain: 0 }),
      new BiquadFilterNode(ctx, { type: 'peaking', frequency: 1000, Q: 0.7, gain: 0 }),
      new BiquadFilterNode(ctx, { type: 'highshelf', frequency: EQ_HIGH_HZ, gain: 0 }),
    ];
    input.connect(bands[0]!).connect(bands[1]!).connect(bands[2]!).connect(eqOut);
    eqNodes.push(...bands);
    setEq = (band, db, killed) => bands[band]!.gain.setTargetAtTime(killed ? -150 : db, ctx.currentTime, 0.004);
  }
  const volume = new GainNode(ctx, { gain: 1 });
  const crossfader = new GainNode(ctx, { gain: 1 });
  // QuickEffect insertion point: a pass-through gain between EQ and volume. An
  // EffectUnit is spliced in here (eqOut → quickFxIn → [unit] → volume).
  const quickFxIn = new GainNode(ctx, { gain: 1 });
  // PFL tap: post-volume, pre-crossfader. 0 until the deck's pfl/cue is on.
  const pflGate = new GainNode(ctx, { gain: 0 });

  // Chain: input → EQ → quickFxIn → volume → crossfader → fxDry → output
  eqOut.connect(quickFxIn);
  quickFxIn.connect(volume); // default: no effect (direct)
  volume.connect(crossfader);
  const fxDry = new GainNode(ctx, { gain: 1 });
  crossfader.connect(fxDry);
  volume.connect(pflGate); // parallel cue tap, independent of the crossfader

  return {
    eqType,
    setEq,
    volume,
    crossfader,
    quickFxIn,
    pflGate,
    input,
    fxDry,
    output: fxDry,
    pflOutput: pflGate,
  };
}

/**
 * Map an EQ knob value (0..1..4, where 1 == unity) to a dB gain for a shelf/peak
 * filter. Mixxx's EQ knobs go to full-kill at 0 and boost above unity. We use a
 * simple curve: unity (1.0) → 0 dB; 0 → -26 dB (near-kill); 4 → +12 dB.
 */
export function eqKnobToDb(value: number): number {
  if (value <= 1) {
    // 0 → -26 dB, 1 → 0 dB
    return (value - 1) * 26;
  }
  // 1 → 0 dB, 4 → +12 dB
  return ((value - 1) / 3) * 12;
}
