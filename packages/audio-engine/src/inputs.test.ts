import { describe, it, expect } from 'vitest';
import { duckGain, rms } from './inputs.js';

describe('talkover ducking decision', () => {
  it('off never ducks', () => {
    expect(duckGain(0, 0.6, 1, 1)).toBe(1);
  });
  it('auto ducks only while a mic is heard', () => {
    expect(duckGain(1, 0.6, 1, 0)).toBe(1);
    expect(duckGain(1, 0.6, 1, 1)).toBeCloseTo(0.4);
  });
  it('manual ducks whenever a mic is on air', () => {
    expect(duckGain(2, 0.5, 1, 0)).toBe(0.5);
    expect(duckGain(2, 0.5, 0, 0)).toBe(1);
  });
  it('clamps strength', () => {
    expect(duckGain(2, 3, 1, 0)).toBe(0);
  });
});

describe('rms', () => {
  it('of a full-scale square is 1', () => {
    expect(rms(new Float32Array([1, -1, 1, -1]))).toBe(1);
  });
  it('of silence is 0', () => {
    expect(rms(new Float32Array(16))).toBe(0);
  });
});
