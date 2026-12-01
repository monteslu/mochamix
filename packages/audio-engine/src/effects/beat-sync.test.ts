import { describe, it, expect } from 'vitest';
import { snapBeats, beatsToSeconds, getEffect } from './builtin-effects.js';
import { EFFECT_CATALOG } from './effect-unit-control.js';

describe('tempo-synced effects', () => {
  it('snaps a knob value to musical note lengths', () => {
    expect(snapBeats(0.49)).toBe(0.5);
    expect(snapBeats(0.7)).toBe(0.75);
    expect(snapBeats(1.3)).toBe(1.5);
    expect(snapBeats(100)).toBe(8);
  });
  it('converts beats to seconds at the routed tempo', () => {
    expect(beatsToSeconds(1, 120)).toBeCloseTo(0.5);
    expect(beatsToSeconds(0.5, 128)).toBeCloseTo(60 / 128 / 2);
    expect(beatsToSeconds(1, 0)).toBeCloseTo(0.5); // unknown tempo falls back to 120
  });
  it('every catalog effect is registered with sane param ranges', () => {
    for (const id of EFFECT_CATALOG) {
      const e = getEffect(id);
      expect(e, id).toBeDefined();
      for (const p of e!.manifest.params) {
        expect(p.max, `${id}.${p.key}`).toBeGreaterThan(p.min);
        expect(p.default).toBeGreaterThanOrEqual(p.min);
        expect(p.default).toBeLessThanOrEqual(p.max);
      }
    }
    expect(EFFECT_CATALOG.length).toBeGreaterThanOrEqual(11);
  });
});
