import { describe, it, expect } from 'vitest';
import { anlzBeatsToTempoMarkers, anlzToInteropCues, parseAnlz, RekordboxAnlzError } from './anlz.js';
import {
  buildFixtureAnlz1Dat,
  buildFixtureAnlz1Ext,
  buildFixtureAnlz2Dat,
  TRACK1_BEATS,
  TRACK1_PATH,
} from './fixture.js';
import { buildAnlz, pco2Tag, pqtzTag } from './test-builder.js';

describe('parseAnlz', () => {
  it('reads PPTH, PQTZ and PCOB from a .DAT and skips other tags', () => {
    const f = parseAnlz(buildFixtureAnlz1Dat());
    expect(f.tags).toEqual(['PPTH', 'PVBR', 'PQTZ', 'PWAV', 'PCOB', 'PCOB']);
    expect(f.path).toBe(TRACK1_PATH);
    expect(f.beats).toEqual(TRACK1_BEATS);
    expect(f.cues).toEqual([
      { list: 'hot', source: 'PCOB', hotCue: 1, status: 1, type: 'cue', timeMs: 1000 },
      { list: 'memory', source: 'PCOB', hotCue: 0, status: 1, type: 'cue', timeMs: 500 },
    ]);
  });

  it('reads PCO2 extended cues with names, colors and loop lengths', () => {
    const f = parseAnlz(buildFixtureAnlz1Ext());
    expect(f.cues).toEqual([
      {
        list: 'hot',
        source: 'PCO2',
        hotCue: 1,
        type: 'cue',
        timeMs: 1964,
        colorId: 0,
        comment: 'Drop',
        colorCode: 0x22,
        color: 0x28e214,
      },
      {
        list: 'hot',
        source: 'PCO2',
        hotCue: 2,
        type: 'loop',
        timeMs: 2452,
        loopTimeMs: 4329,
        colorId: 0,
        colorCode: 0,
        loopNumerator: 4,
        loopDenominator: 1,
      },
    ]);
  });

  it('throws clear errors on truncated or foreign data', () => {
    const dat = buildFixtureAnlz1Dat();
    expect(() => parseAnlz(dat.subarray(0, 8))).toThrow(RekordboxAnlzError);
    expect(() => parseAnlz(dat.subarray(0, dat.length - 10))).toThrow(/truncated/);
    expect(() => parseAnlz(new TextEncoder().encode('RIFF....WAVEfmt '))).toThrow(/PMAI/);
    // Header length consistent but a tag claims more than is there.
    const bad = buildAnlz([pqtzTag(TRACK1_BEATS)]);
    new DataView(bad.buffer).setUint32(0x1c + 8, 9999);
    expect(() => parseAnlz(bad)).toThrow(/PQTZ at offset 28 claims 9999 bytes/);
  });
});

describe('anlz to neutral model', () => {
  it('collapses beats into tempo markers at tempo changes', () => {
    expect(anlzBeatsToTempoMarkers(TRACK1_BEATS)).toEqual([
      { startSec: 0.5, bpm: 123, beatInBar: 1 },
      { startSec: 2.452, bpm: 128, beatInBar: 1 },
    ]);
    expect(anlzBeatsToTempoMarkers([])).toEqual([]);
  });

  it('prefers PCO2 per list and falls back to PCOB', () => {
    const cues = anlzToInteropCues([parseAnlz(buildFixtureAnlz1Dat()), parseAnlz(buildFixtureAnlz1Ext())]);
    expect(cues).toEqual([
      { kind: 'memory', index: -1, startSec: 0.5 },
      { kind: 'hotcue', index: 0, startSec: 1.964, label: 'Drop', color: 0x28e214 },
      { kind: 'loop', index: 1, startSec: 2.452, endSec: 4.329 },
    ]);
  });

  it('maps PCOB-only hot cues and memory loops', () => {
    expect(anlzToInteropCues([parseAnlz(buildFixtureAnlz2Dat())])).toEqual([
      { kind: 'loop', index: -1, startSec: 1, endSec: 3 },
      { kind: 'hotcue', index: 2, startSec: 7 },
    ]);
  });

  it('colors PCO2 memory cues from the palette via color id', () => {
    const f = parseAnlz(
      buildAnlz([pco2Tag(0, [{ hotCue: 0, type: 1, timeMs: 250, colorId: 5, comment: 'Intro' }])]),
    );
    expect(anlzToInteropCues([f])).toEqual([
      { kind: 'memory', index: -1, startSec: 0.25, label: 'Intro', color: 0x00ff00 },
    ]);
  });
});
