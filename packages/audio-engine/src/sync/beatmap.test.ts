import { describe, it, expect } from 'vitest';
import { isVariableTempo, beatsFromDownbeats, nearestBeat, beatLengthAt, advanceBeats } from './beatmap.js';

const steady = Array.from({ length: 32 }, (_, i) => 1000 + i * 96000); // 120 BPM @ 48k
// a live take: bars drift between 92000 and 100000 frames
const live = (() => {
  const out = [1000];
  for (let i = 1; i < 32; i++) out.push(out[i - 1]! + 96000 + Math.round(4000 * Math.sin(i / 3)));
  return out;
})();

describe('flexible beatgrid (bar-resolution beat map)', () => {
  it('a click-tight track is not variable; a live take is', () => {
    expect(isVariableTempo(steady)).toBe(false);
    expect(isVariableTempo(live)).toBe(true);
  });
  it('splits each bar into 4 beats that follow the bar length', () => {
    const b = beatsFromDownbeats([0, 100, 220]);
    expect([...b]).toEqual([0, 25, 50, 75, 100, 130, 160, 190, 220]);
  });
  it('nearest beat / local beat length / advance follow the local tempo', () => {
    const b = beatsFromDownbeats([0, 100, 220]);
    expect(nearestBeat(b, 112)).toBe(100);
    expect(nearestBeat(b, 118)).toBe(130);
    expect(beatLengthAt(b, 10)).toBe(25);
    expect(beatLengthAt(b, 150)).toBe(30);
    // frame 90 is 0.6 into beat 3 (75..100); +2 beats crosses into the slower bar: 130 + 0.6*30
    expect(advanceBeats(b, 90, 2)).toBeCloseTo(148, 5);
    expect(advanceBeats(b, 160, -4)).toBeCloseTo(50, 5);
  });
});
