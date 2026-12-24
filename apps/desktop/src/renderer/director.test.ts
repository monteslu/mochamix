import { it, expect } from 'vitest';
import { gridEntries, planSet, phaseMiss, rehearse, dynamics, type ProgramTrack } from './director.js';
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

it('prioritizes phrase starts and reports level changes', () => {
  const d = {
    frames: 40000,
    sampleRate: 1000,
    title: 'test',
    mix: [new Float32Array(40000).fill(0.4)],
    stems: null,
  };
  const tests = rehearse(d, d, 0, [8, 16], 8, 1, { first: 0, bar: 2 });
  expect(tests[0]!.into).toBe(16);
  expect(tests[0]!.score).toBeGreaterThan(tests[1]!.score);
  expect(tests[0]!.deltaDb).toBeCloseTo(0, 2);
});
it('applies explicit shared votes without changing the source library', () => {
  const pool = ['pop', 'funk'].map(
    (genre, id) => ({ id, genre, title: String(id), duration: 120, bpm: 115 }) as ProgramTrack,
  );
  const brief = { minutes: 1, curve: ['steady' as const], venue: '', crowd: '' };
  expect(planSet(pool, brief, { songs: {}, pairs: {}, shared: { funk: 1 } }, 4).set[0]?.id).toBe(1);
  expect(planSet(pool, brief, { songs: {}, pairs: {} }, 4).set[0]?.id).toBe(0);
});

it('uses the actual mixer curve, detects center cancellation and distinguishes mute from silence', () => {
  const d = {
    title: 'test',
    frames: 4000,
    sampleRate: 1000,
    mix: [new Float32Array(4000).fill(0.2)],
    stems: null,
  };
  const mixer = {
    side: -1,
    curve: 0.5,
    reverse: false,
    outgoing: { orientation: 0, gain: 1 },
    incoming: { orientation: 2, gain: 0.5 },
  };
  const check = () => rehearse(d, d, 0, [0], 4, 1, undefined, mixer)[0]!;
  expect(check().deltaDb).toBeCloseTo(-6.02, 2);
  expect(check().trimDb).toBeCloseTo(6, 1);
  mixer.incoming.gain = 1;
  const neutral = check();
  mixer.curve = 4;
  expect(check().dipDb).toBeGreaterThan(8);
  expect(check().score).toBeLessThan(neutral.score);
  mixer.curve = 0.5;
  const inverted = { ...d, mix: [new Float32Array(4000).fill(-0.2)] };
  expect(rehearse(d, inverted, 0, [0], 4)[0]!.dipDb).toBeGreaterThan(10);
  mixer.incoming.gain = 0;
  expect(check()).toMatchObject({ silent: false, blocked: true, trimDb: null });
  mixer.incoming.gain = 1;
  mixer.reverse = true;
  expect(check().blocked).toBe(true);
});

it('offers beat one and snaps automatic entries without overrunning a full fade', () => {
  expect(gridEntries([0, 16.18, 16.31, 18.21], 0.25, 120, 18)).toEqual([0.25, 16.25]);
  expect(gridEntries([0, 2], 1, 120, 0.5)).toEqual([0, 2]);
});
