import { describe, it, expect } from 'vitest';
import { writeOpenLibrary, parseOpenLibrary, OpenLibraryError } from './open-library.js';
import { detectFormat } from './detect.js';
import type { InteropLibrary } from './model.js';

const lib: InteropLibrary = {
  tracks: [
    {
      location: 'C:/Music/Daft Punk – One More Time.mp3',
      title: 'One More Time',
      artist: 'Daft Punk',
      bpm: 122.5,
      key: '8A',
      color: 0xff0000,
      firstBeatSec: 0.123,
      beatgrid: [{ startSec: 0.123, bpm: 122.5, meter: '4/4', beatInBar: 1 }],
      cues: [
        { kind: 'hotcue', index: 0, startSec: 64.5, label: 'Drop "1"', color: 0x00ff00 },
        { kind: 'loop', index: 1, startSec: 96, endSec: 98 },
        { kind: 'main', index: -1, startSec: 0.123 },
      ],
    },
  ],
  playlists: [{ name: 'Friday', path: ['Gigs', '2026'], trackLocations: ['C:/Music/Daft Punk – One More Time.mp3'], kind: 'playlist' }],
};

describe('MochaMix Open Library JSON', () => {
  it('round-trips the neutral model exactly', () => {
    expect(parseOpenLibrary(writeOpenLibrary(lib))).toEqual(lib);
  });
  it('is detected by content', () => {
    expect(detectFormat('export.json', writeOpenLibrary(lib))).toBe('mochamix-library');
  });
  it('rejects other JSON and future major versions; drops malformed entries', () => {
    expect(() => parseOpenLibrary('{"tracks":[]}')).toThrow(OpenLibraryError);
    expect(() => parseOpenLibrary('{"format":"mochamix-library","version":99}')).toThrow(/version/);
    const messy = parseOpenLibrary(
      JSON.stringify({ format: 'mochamix-library', version: 1, extra: 1, tracks: [{ location: '' }, { location: '/a.mp3', cues: [{ kind: 'bogus', index: 0, startSec: 1 }] }] }),
    );
    expect(messy.tracks).toEqual([{ location: '/a.mp3', cues: [] }]);
  });
});
