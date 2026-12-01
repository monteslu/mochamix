import { describe, it, expect } from 'vitest';
import { videoTargetSec, videoSyncStep } from './video-sync.js';

describe('music video sync', () => {
  it('extrapolates the deck position by its rate since the frame was sent', () => {
    expect(videoTargetSec({ loaded: true, playing: true, positionSec: 10, rate: 1.05 }, 1000, 1200)).toBeCloseTo(10.21);
    expect(videoTargetSec({ loaded: true, playing: false, positionSec: 10, rate: 1 }, 1000, 5000)).toBe(10);
  });
  it('hard-seeks big jumps, trims small drift, pauses when the deck stops', () => {
    expect(videoSyncStep(5, 30, 1).seekTo).toBe(30);
    const ahead = videoSyncStep(10.05, 10, 1);
    expect(ahead.seekTo).toBeUndefined();
    expect(ahead.playbackRate).toBeLessThan(1);
    expect(videoSyncStep(9.95, 10, 1).playbackRate).toBeGreaterThan(1);
    expect(videoSyncStep(10, 10, 1.08).playbackRate).toBeCloseTo(1.08);
    expect(videoSyncStep(10, 10, 0).paused).toBe(true);
  });
});
