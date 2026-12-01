import { describe, it, expect } from 'vitest';
import { grabRange } from './sampler-loader.js';
import { sliceChannels } from './deck-audio.js';

describe('grab bars into a sampler', () => {
  it('starts on the beat nearest the playhead and spans whole bars', () => {
    // 120 BPM @ 48k: beat = 24000 frames, first beat at 1000
    const r = grabRange(1000 + 24000 * 10 + 9000, 1000, 120, 48000, 2);
    expect(r.start).toBe(1000 + 24000 * 10);
    expect(r.length).toBe(24000 * 8);
    expect(grabRange(1000 + 24000 * 10 + 15000, 1000, 120, 48000, 1).start).toBe(1000 + 24000 * 11);
  });
  it('slices clamped copies', () => {
    const c = Float32Array.from([0, 1, 2, 3, 4]);
    expect([...sliceChannels([c], 3, 10)[0]!]).toEqual([3, 4]);
    const s = sliceChannels([c], 1, 2)[0]!;
    s[0] = 99;
    expect(c[1]).toBe(1); // a copy, not a view
  });
});
