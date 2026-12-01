import { describe, it, expect } from 'vitest';
import { samplerTempoRate } from './samplers.js';

describe('sampler tempo follow', () => {
  it('matches the deck tempo', () => {
    expect(samplerTempoRate(120, 126)).toBeCloseTo(1.05);
  });
  it('folds octaves so a half/double-time loop plays near 1x', () => {
    expect(samplerTempoRate(70, 140)).toBeCloseTo(1);
    expect(samplerTempoRate(174, 87)).toBeCloseTo(1);
    expect(samplerTempoRate(100, 160)).toBeCloseTo(0.8);
  });
  it('unknown tempo plays at 1x', () => {
    expect(samplerTempoRate(0, 128)).toBe(1);
    expect(samplerTempoRate(128, 0)).toBe(1);
  });
});
