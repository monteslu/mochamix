/**
 * Timecode signal generator (test signals for vinyl control), built from xwax's decoder
 * model (csrc/xwax/timecoder.c) for the Serato codes: a quadrature carrier (primary =
 * right, secondary = left, lagging on forward play), one bit per cycle read at the
 * primary's positive peak (high amplitude = 1), bits from the LFSR (state = fwd(state)
 * each cycle, bit = the new MSB). Position `startMs` = cycles from the seed (1 kHz).
 * Not a hot path: tests and setup only.
 */

const DEFS = {
  serato_2a: { bits: 20, seed: 0x59017, taps: 0x361e4, hz: 1000 },
  serato_2b: { bits: 20, seed: 0x8f3c6, taps: 0x4f0d8, hz: 1000 },
  serato_cd: { bits: 20, seed: 0xd8b40, taps: 0x34d54, hz: 1000 },
} as const;

function lfsr(code: number, taps: number): number {
  let t = code & taps;
  let x = 0;
  while (t) {
    x += t & 1;
    t >>>= 1;
  }
  return x & 1;
}

export function generateTimecode(opts: {
  code?: keyof typeof DEFS;
  sampleRate: number;
  seconds: number;
  /** platter speed ratio, negative = backwards */
  pitch: number;
  startMs: number;
  amplitude?: number;
}): { left: Float32Array; right: Float32Array } {
  const d = DEFS[opts.code ?? 'serato_2a'];
  const n = Math.round(opts.sampleRate * opts.seconds);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const cycles = Math.ceil(Math.abs(opts.pitch) * d.hz * opts.seconds) + opts.startMs + 4;
  const bits = new Uint8Array(cycles + 1);
  let s: number = d.seed;
  for (let k = 1; k <= cycles; k++) {
    s = (s >>> 1) | (lfsr(s, d.taps | 1) << (d.bits - 1));
    bits[k] = s >>> (d.bits - 1);
  }
  const amp = opts.amplitude ?? 0.5;
  let theta = 2 * Math.PI * opts.startMs;
  const dTheta = (2 * Math.PI * d.hz * opts.pitch) / opts.sampleRate;
  for (let i = 0; i < n; i++) {
    const k = Math.max(0, Math.floor(theta / (2 * Math.PI)));
    const a = amp * (bits[k] ? 1 : 0.6);
    right[i] = a * Math.sin(theta);
    left[i] = -a * Math.cos(theta);
    theta += dTheta;
  }
  return { left, right };
}
