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
