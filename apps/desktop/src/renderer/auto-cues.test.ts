import { describe, it, expect } from 'vitest';
import { autoCues, barStarts } from './auto-cues.js';

/** A synthetic arrangement: per 8-bar phrase energy levels, bar = 1000 frames. */
function song(levels: number[], vocalLevels?: number[]) {
  const bar = 1000;
  const frames = levels.length * 8 * bar;
  const e = new Float32Array(frames);
  const v = new Float32Array(frames);
  levels.forEach((lv, p) => {
    for (let i = p * 8 * bar; i < (p + 1) * 8 * bar; i++) {
      e[i] = (i % 2 ? 1 : -1) * lv;
      v[i] = (i % 2 ? 1 : -1) * (vocalLevels?.[p] ?? 0);
    }
  });
  // 120 BPM at 500 Hz = 1000-frame bars
  return { frames, bars: barStarts(frames, null, 120, 0, 500), energy: [e], vocals: vocalLevels ? [v] : null };
}

describe('auto cues from phrase energy', () => {
  it('finds intro, drop, break and outro in a classic arrangement', () => {
    // intro, build, DROP, drop, BREAK, build, drop, outro
    const s = song([0.2, 0.3, 0.9, 0.9, 0.3, 0.5, 0.9, 0.3]);
    const cues = autoCues(s);
    const at = (l: string) => cues.find((c) => c.label === l)?.frame;
    expect(at('Intro')).toBe(0);
    expect(at('Drop')).toBe(2 * 8000);
    expect(at('Break')).toBe(4 * 8000);
    expect(at('Outro')).toBe(7 * 8000);
  });
  it('marks where the vocal comes in on stem tracks', () => {
    const s = song([0.3, 0.3, 0.8, 0.8, 0.8, 0.3], [0, 0, 0, 0.6, 0.6, 0.1]);
    expect(autoCues(s).find((c) => c.label === 'Vocal in')?.frame).toBe(3 * 8000);
  });
  it('a flat track gets just an intro (no fake drop)', () => {
    const cues = autoCues(song([0.5, 0.5, 0.5, 0.5, 0.5]));
    expect(cues.map((c) => c.label)).toEqual(['Intro']);
  });
});
