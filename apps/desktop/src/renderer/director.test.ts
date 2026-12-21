import { it, expect } from 'vitest';
import { planSet, phaseMiss, rehearse, dynamics, type ProgramTrack } from './director.js';
it('accounts for overlap, excludes repeats and applies genre feedback', () => {
  const pool = [1, 2, 3].map(
    (id) =>
      ({
        id,
        bpm: 115,
        title: String(id),
        genre: id === 2 ? 'funk' : 'pop',
        duration: 40,
      }) as ProgramTrack,
  );
  const result = planSet(
    pool,
    { minutes: 1, curve: ['steady'], crowd: '', venue: '' },
    { songs: {}, pairs: {}, genres: { '"funk"': 2 } },
    5,
    undefined,
    new Set([3]),
  );
  expect(result.set.map((t) => t.id)).toEqual([2, 1]);
  expect(result.seconds).toBe(75);
  expect(phaseMiss(10, 9.97)).toBe(false);
  expect(phaseMiss(10, 10.25)).toBe(true);
});
it('detects a right-only entry after a silent intro', () => {
  const d = {
    frames: 32000,
    sampleRate: 1000,
    title: 'test',
    mix: [new Float32Array(32000), new Float32Array(32000).fill(0.5, 16000)],
    stems: null,
  };
  const tests = rehearse(d, d, 0, [0, 16], 8);
  expect(tests.map((t) => t.silent)).toEqual([false, true]);
  expect(dynamics(d, 120)[1]!.change).toBeGreaterThan(10);
});
