import { expect, it } from 'vitest';
import { variableBars, trim, matches, empty, learnedOffset } from './preparation.js';
import { splitPcm } from './splits.js';
import { encodeWav } from '@dj/codec';
it('changes grid spacing at anchors and respects beat within bar', () => {
  expect([
    ...variableBars(
      [
        { startSec: 0, bpm: 120 },
        { startSec: 4, bpm: 60, beatInBar: 3 },
      ],
      { frames: 1100, sampleRate: 100 },
    ),
  ]).toEqual([0, 200, 600, 1000]);
  expect(learnedOffset([4, 40, 4])).toBe(4);
});
it('filters by every term, tempo, stems and rating', () => {
  const t = {
    id: 7,
    artist: 'Kai',
    title: 'Stars',
    key: '8A',
    genre: 'House',
    filename: '7.wav',
    bpm: 123,
    rating: 4,
    stemPath: '7.stem.mp4',
  };
  const r = { ...empty, query: 'kai 8a', min: 120, rating: 3, stems: true };
  expect(matches(t, r)).toBe(true);
  expect(matches({ ...t, stemPath: null }, r)).toBe(false);
  expect(matches({ ...t, rating: 1 }, r)).toBe(false);
});
it('limits ReplayGain to peak headroom', () => {
  expect(
    trim(
      {
        frames: 3,
        sampleRate: 100,
        mix: [Float32Array.of(0.5, 0.1, 0.1)],
        title: 'x',
        stems: null,
      },
      { db: 6, peak: 0.9 },
    ),
  ).toBeCloseTo(1.1);
});
it('splits the full original recording without dropping samples', () => {
  const w = encodeWav(new Float32Array(6000), 2, 1000, 16);
  expect(splitPcm(w, [1, 2]).map((a) => a.byteLength)).toEqual([4044, 4044, 4044]);
});
