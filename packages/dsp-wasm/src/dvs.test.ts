import { describe, it, expect } from 'vitest';
import { WasmDvs } from './dvs.js';
import { generateTimecode } from './timecode-gen.js';

const timecode = (sr: number, seconds: number, pitch: number, startMs: number) => generateTimecode({ sampleRate: sr, seconds, pitch, startMs });

function decode(sig: { left: Float32Array; right: Float32Array }, sr = 48000) {
  const dvs = new WasmDvs();
  expect(dvs.init(0, 'serato_2a', 1, sr)).toBe(true);
  const pitches: number[] = [];
  let pos = -1;
  for (let off = 0; off < sig.left.length; off += 128) {
    dvs.submit(0, sig.left.subarray(off, off + 128), sig.right.subarray(off, off + 128), Math.min(128, sig.left.length - off));
    pitches.push(dvs.pitch(0));
    const p = dvs.positionMs(0);
    if (p >= 0) pos = p;
  }
  return { pitch: pitches.slice(-50).reduce((a, b) => a + b) / 50, pos };
}

describe('DVS timecode decoding (xwax in WASM)', () => {
  it('decodes nominal speed and the absolute position', () => {
    const r = decode(timecode(48000, 2, 1, 5000));
    expect(r.pitch).toBeCloseTo(1, 2);
    // started at cycle 5000, played 2 s at 1 kHz -> ~7000 ms
    expect(Math.abs(r.pos - 7000)).toBeLessThan(15);
  });
  it('tracks a pitched record', () => {
    expect(decode(timecode(48000, 2, 1.08, 20000)).pitch).toBeCloseTo(1.08, 2);
    expect(decode(timecode(48000, 2, 0.9, 20000)).pitch).toBeCloseTo(0.9, 2);
  });
  it('reads backwards play as negative pitch', () => {
    expect(decode(timecode(48000, 1, -1, 60000)).pitch).toBeCloseTo(-1, 2);
  });
  it('silence: no pitch, no position', () => {
    const z = new Float32Array(48000);
    const r = decode({ left: z, right: z });
    expect(Math.abs(r.pitch)).toBeLessThan(0.01);
    expect(r.pos).toBe(-1);
  });
});

describe('DVS under turntable-like degradation', () => {
  /** Real decks are not ideal: wow/flutter, hiss, level drift, an unbalanced channel. */
  function degrade(sig: { left: Float32Array; right: Float32Array }, sr: number) {
    let seed = 1;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) * 2 - 1;
    const n = sig.left.length;
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    let pos = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      // wow 0.6 Hz +-0.4%, flutter 9 Hz +-0.1%: resample by a wobbling read position
      pos += 1 + 0.004 * Math.sin(2 * Math.PI * 0.6 * t) + 0.001 * Math.sin(2 * Math.PI * 9 * t);
      const k = Math.min(n - 2, Math.floor(pos));
      const f = pos - k;
      const gain = 0.8 + 0.2 * Math.sin(2 * Math.PI * 0.2 * t); // level drift
      left[i] = (sig.left[k]! * (1 - f) + sig.left[k + 1]! * f) * gain * 0.85 + rnd() * 0.01; // channel imbalance + hiss
      right[i] = (sig.right[k]! * (1 - f) + sig.right[k + 1]! * f) * gain + rnd() * 0.01;
    }
    return { left, right };
  }
  it('still tracks pitch and keeps an absolute position fix', () => {
    const r = decode(degrade(timecode(48000, 3, 1, 40_000), 48000));
    expect(r.pitch).toBeGreaterThan(0.98);
    expect(r.pitch).toBeLessThan(1.02);
    expect(Math.abs(r.pos - 43_000)).toBeLessThan(60);
  });
});
