import { describe, it, expect } from 'vitest';
import { EQ_LOW_HZ, EQ_HIGH_HZ, BUTTERWORTH_Q_DB } from './deck-graph.js';

/** Web Audio BiquadFilterNode coefficients (spec formulas). lowpass/highpass Q is in dB,
 *  allpass Q is linear. Returns H(e^jw) at `f`. */
function biquad(type: 'lowpass' | 'highpass' | 'allpass', f0: number, q: number, sr: number) {
  const w0 = (2 * Math.PI * f0) / sr;
  const alpha = type === 'allpass' ? Math.sin(w0) / (2 * q) : Math.sin(w0) / (2 * Math.pow(10, q / 20));
  const c = Math.cos(w0);
  let b: number[];
  if (type === 'lowpass') b = [(1 - c) / 2, 1 - c, (1 - c) / 2];
  else if (type === 'highpass') b = [(1 + c) / 2, -(1 + c), (1 + c) / 2];
  else b = [1 - alpha, -2 * c, 1 + alpha];
  const a = [1 + alpha, -2 * c, 1 - alpha];
  return (f: number): [number, number] => {
    const w = (2 * Math.PI * f) / sr;
    const z1: [number, number] = [Math.cos(-w), Math.sin(-w)];
    const z2: [number, number] = [Math.cos(-2 * w), Math.sin(-2 * w)];
    const poly = (k: number[]): [number, number] => [k[0]! + k[1]! * z1[0] + k[2]! * z2[0], k[1]! * z1[1] + k[2]! * z2[1]];
    const [nr, ni] = poly(b);
    const [dr, di] = poly(a);
    const den = dr * dr + di * di;
    return [(nr * dr + ni * di) / den, (ni * dr - nr * di) / den];
  };
}
const mul = (x: [number, number], y: [number, number]): [number, number] => [x[0] * y[0] - x[1] * y[1], x[0] * y[1] + x[1] * y[0]];

describe('Linkwitz-Riley isolator EQ', () => {
  const sr = 48000;
  const lp1 = biquad('lowpass', EQ_LOW_HZ, BUTTERWORTH_Q_DB, sr);
  const hp1 = biquad('highpass', EQ_LOW_HZ, BUTTERWORTH_Q_DB, sr);
  const lp2 = biquad('lowpass', EQ_HIGH_HZ, BUTTERWORTH_Q_DB, sr);
  const hp2 = biquad('highpass', EQ_HIGH_HZ, BUTTERWORTH_Q_DB, sr);
  const ap2 = biquad('allpass', EQ_HIGH_HZ, Math.SQRT1_2, sr);
  const bands = (f: number) => {
    const low = mul(mul(lp1(f), lp1(f)), ap2(f));
    const rest = mul(hp1(f), hp1(f));
    const mid = mul(rest, mul(lp2(f), lp2(f)));
    const high = mul(rest, mul(hp2(f), hp2(f)));
    return { low, mid, high };
  };
  const db = (c: [number, number]) => 20 * Math.log10(Math.hypot(c[0], c[1]));

  it('at unity the three bands sum flat (within 0.1 dB) from 20 Hz to 20 kHz', () => {
    for (let f = 20; f <= 20000; f *= 1.12) {
      const { low, mid, high } = bands(f);
      const sum: [number, number] = [low[0] + mid[0] + high[0], low[1] + mid[1] + high[1]];
      expect(Math.abs(db(sum)), `${f.toFixed(0)} Hz`).toBeLessThan(0.1);
    }
  });

  it('each band is -6 dB at its crossovers (LR4) and isolates its range', () => {
    expect(db(bands(EQ_LOW_HZ).low)).toBeCloseTo(-6.02, 0);
    expect(db(bands(50).high)).toBeLessThan(-60); // killing high leaves bass untouched
    expect(db(bands(10000).low)).toBeLessThan(-60);
    expect(db(bands(800).mid)).toBeGreaterThan(-1);
  });
});
