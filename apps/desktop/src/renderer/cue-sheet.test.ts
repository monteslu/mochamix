import { describe, it, expect } from 'vitest';
import { buildCueSheet, cueTime } from './cue-sheet.js';

describe('cue sheet', () => {
  it('formats mm:ss:ff at 75 frames/s', () => {
    expect(cueTime(0)).toBe('00:00:00');
    expect(cueTime(61.5)).toBe('01:01:37');
    expect(cueTime(3600)).toBe('60:00:00');
  });
  it('lists tracks in start order with quoted titles', () => {
    const s = buildCueSheet({
      title: 'Mix',
      performer: 'DJ',
      fileType: 'WAVE',
      tracks: [
        { title: 'B "two"', artist: 'Y', startSec: 200 },
        { title: 'A', artist: 'X', startSec: 0 },
      ],
    });
    expect(s).toContain('FILE "__FILE__" WAVE');
    expect(s.indexOf('TITLE "A"')).toBeLessThan(s.indexOf("TITLE \"B 'two'\""));
    expect(s).toContain('TRACK 02 AUDIO');
    expect(s).toContain('INDEX 01 03:20:00');
  });
});
