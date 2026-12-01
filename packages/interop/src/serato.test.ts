import { describe, it, expect } from 'vitest';
import {
  concatBytes,
  encodeUtf16be,
  base64Decode,
  seratoBase64Encode,
  readFields,
} from './serato/binary.js';
import {
  parseSeratoCrate,
  writeSeratoCrate,
  seratoCrateToPlaylist,
  playlistToSeratoCrate,
  crateNameFromFilename,
  crateFilename,
  absoluteToSeratoPath,
  seratoPathToAbsolute,
  SERATO_CRATE_VERSION,
} from './serato/crate.js';
import { parseSeratoDatabase } from './serato/database.js';
import {
  decodeMarkers2,
  encodeMarkers2,
  dumpMarkers2Inner,
  markers2ToInterop,
  interopToMarkers2,
  type SeratoMarkers2,
} from './serato/markers2.js';
import {
  decodeBeatgrid,
  encodeBeatgrid,
  beatgridToTempoMarkers,
  tempoMarkersToBeatgrid,
} from './serato/beatgrid.js';
import {
  seratoTrackColorToDisplayed,
  seratoTrackColorFromDisplayed,
  seratoHotcueColorToDisplayed,
  seratoHotcueColorFromDisplayed,
} from './serato/color.js';

const enc = new TextEncoder();
const u32 = (n: number) =>
  Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const tag = (name: string, data: Uint8Array) =>
  concatBytes([enc.encode(name), u32(data.length), data]);
const utf16 = (s: string) => encodeUtf16be(s);

describe('Serato crates', () => {
  const crateBytes = concatBytes([
    tag('vrsn', utf16('1.0/Serato ScratchLive Crate')),
    tag('osrt', concatBytes([tag('tvcn', utf16('bpm')), tag('brev', Uint8Array.of(1))])),
    tag('ovct', concatBytes([tag('tvcn', utf16('song')), tag('tvcw', utf16('0'))])),
    tag('ovct', concatBytes([tag('tvcn', utf16('artist')), tag('tvcw', utf16('0'))])),
    tag('otrk', tag('ptrk', utf16('Users/dj/Music/Café one.mp3'))),
    tag('otrk', tag('ptrk', utf16('Users/dj/Music/日本/two.flac'))),
  ]);

  it('parses version, columns and track paths', () => {
    expect(parseSeratoCrate(crateBytes)).toEqual({
      version: '1.0/Serato ScratchLive Crate',
      columns: ['song', 'artist'],
      sortColumn: 'bpm',
      trackPaths: ['Users/dj/Music/Café one.mp3', 'Users/dj/Music/日本/two.flac'],
    });
  });

  it('round-trips through the writer', () => {
    const parsed = parseSeratoCrate(crateBytes);
    expect(parseSeratoCrate(writeSeratoCrate(parsed))).toEqual(parsed);
  });

  it('writes a well-formed default crate', () => {
    const bytes = writeSeratoCrate({ trackPaths: ['a/b.mp3'] });
    const fields = readFields(bytes);
    expect(fields[0]!.tag).toBe('vrsn');
    expect(fields.at(-1)!.tag).toBe('otrk');
    const c = parseSeratoCrate(bytes);
    expect(c.version).toBe(SERATO_CRATE_VERSION);
    expect(c.columns.length).toBeGreaterThan(0);
    expect(c.trackPaths).toEqual(['a/b.mp3']);
  });

  it('ignores a truncated trailing field', () => {
    const truncated = crateBytes.subarray(0, crateBytes.length - 3);
    expect(parseSeratoCrate(truncated).trackPaths).toEqual(['Users/dj/Music/Café one.mp3']);
  });

  it('maps nested crate names and volume-relative paths', () => {
    expect(crateNameFromFilename('/x/_Serato_/Subcrates/Gigs%%2024%%Friday.crate')).toEqual({
      name: 'Friday',
      path: ['Gigs', '2024'],
    });
    expect(crateFilename('Friday', ['Gigs', '2024'])).toBe('Gigs%%2024%%Friday.crate');
    expect(seratoPathToAbsolute('Users/a/x.mp3')).toBe('/Users/a/x.mp3');
    expect(seratoPathToAbsolute('Music/x.mp3', 'E:\\')).toBe('E:/Music/x.mp3');
    expect(seratoPathToAbsolute('Music/x.mp3', '/Volumes/USB/')).toBe('/Volumes/USB/Music/x.mp3');
    expect(absoluteToSeratoPath('/Users/a/x.mp3')).toBe('Users/a/x.mp3');
    expect(absoluteToSeratoPath('/Volumes/USB/Music/x.mp3', '/Volumes/USB')).toBe('Music/x.mp3');
    expect(absoluteToSeratoPath('E:/Music/x.mp3', 'E:/')).toBe('Music/x.mp3');
  });

  it('converts to and from neutral playlists', () => {
    const pl = seratoCrateToPlaylist('Gigs%%Friday.crate', crateBytes, '/');
    expect(pl).toEqual({
      name: 'Friday',
      path: ['Gigs'],
      kind: 'crate',
      trackLocations: ['/Users/dj/Music/Café one.mp3', '/Users/dj/Music/日本/two.flac'],
    });
    const out = playlistToSeratoCrate(pl, '/');
    expect(out.filename).toBe('Gigs%%Friday.crate');
    expect(seratoCrateToPlaylist(out.filename, out.bytes, '/')).toEqual(pl);
  });
});

describe('Serato database V2', () => {
  it('parses tracks', () => {
    const track = concatBytes([
      tag('ttyp', utf16('mp3')),
      tag('pfil', utf16('Users/dj/Music/a.mp3')),
      tag('tsng', utf16('Title')),
      tag('tart', utf16('Artist')),
      tag('talb', utf16('Album')),
      tag('tgen', utf16('Garage')),
      tag('tcom', utf16('hi')),
      tag('ttyr', utf16('1997')),
      tag('tlen', utf16('05:32.50')),
      tag('tbit', utf16('320.0kbps')),
      tag('tsmp', utf16('44.1k')),
      tag('tbpm', utf16('132.00')),
      tag('tkey', utf16('Gm')),
      tag('uadd', u32(1700000000)),
      tag('bmis', Uint8Array.of(0)),
    ]);
    const db = concatBytes([
      tag('vrsn', utf16('2.0/Serato Scratch LIVE Database')),
      tag('otrk', track),
      tag('otrk', tag('tsng', utf16('no path'))),
    ]);
    expect(parseSeratoDatabase(db)).toEqual([
      {
        location: '/Users/dj/Music/a.mp3',
        title: 'Title',
        artist: 'Artist',
        album: 'Album',
        genre: 'Garage',
        comment: 'hi',
        key: 'Gm',
        year: 1997,
        bpm: 132,
        durationSec: 332.5,
        bitrate: 320,
        sampleRate: 44100,
        dateAdded: '2023-11-14T22:13:20.000Z',
        cues: [],
      },
    ]);
  });
});

describe('Serato base64', () => {
  it('splits into 72-char lines and chops padding', () => {
    const data = new Uint8Array(113).map((_, i) => i);
    const s = seratoBase64Encode(data, true);
    const lines = s.split('\n');
    expect(lines.map((l) => l.length)).toEqual([72, 72, 6]);
    // Chopping loses at most the final byte.
    expect(Array.from(base64Decode(s))).toEqual(Array.from(data.subarray(0, 112)));
    expect(Array.from(base64Decode(seratoBase64Encode(data, false)))).toEqual(Array.from(data));
  });
});

describe('Serato Markers2', () => {
  // A minimal real-shaped tag body: COLOR (no color), one CUE at 0 ms, BPMLOCK off.
  const KNOWN = 'AQFDT0xPUgAAAAAEAP///0NVRQAAAAANAAAAAAAAAMwAAAAAAEJQTUxPQ0sAAAAAAQAA';

  it('decodes a known inner body', () => {
    const payload = new Uint8Array(470);
    payload.set([1, 1], 0);
    payload.set(enc.encode(KNOWN), 2);
    expect(decodeMarkers2(payload)).toEqual({
      entries: [
        { type: 'COLOR', color: 0xffffff },
        { type: 'CUE', index: 0, positionMs: 0, color: 0xcc0000, label: '' },
        { type: 'BPMLOCK', locked: false },
      ],
    });
  });

  it('decodes hand-built entries', () => {
    const cue = concatBytes([
      Uint8Array.of(0, 3),
      u32(65432),
      Uint8Array.of(0, 0x00, 0xcc, 0x88, 0, 0),
      enc.encode('Vox ✓'),
      Uint8Array.of(0),
    ]);
    const loop = concatBytes([
      Uint8Array.of(0, 1),
      u32(1000),
      u32(3000),
      Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x00, 0x27, 0xaa, 0xe1, 0x00, 0x01),
      enc.encode('L'),
      Uint8Array.of(0),
    ]);
    const entry = (name: string, d: Uint8Array) =>
      concatBytes([enc.encode(name), Uint8Array.of(0), u32(d.length), d]);
    const inner = concatBytes([
      Uint8Array.of(1, 1),
      entry('COLOR', Uint8Array.of(0, 0xff, 0x99, 0xff)),
      entry('CUE', cue),
      entry('LOOP', loop),
      entry('FUTURE', Uint8Array.of(9, 8, 7)),
      entry('BPMLOCK', Uint8Array.of(1)),
      Uint8Array.of(0),
    ]);
    const b64 = btoa(String.fromCharCode(...inner)).replace(/=+$/, '');
    const payload = concatBytes([Uint8Array.of(1, 1), enc.encode(b64), new Uint8Array(100)]);
    const m = decodeMarkers2(payload);
    expect(m.entries).toEqual([
      { type: 'COLOR', color: 0xff99ff },
      { type: 'CUE', index: 3, positionMs: 65432, color: 0x00cc88, label: 'Vox ✓' },
      {
        type: 'LOOP',
        index: 1,
        startMs: 1000,
        endMs: 3000,
        color: 0x27aae1,
        locked: true,
        label: 'L',
      },
      { type: 'UNKNOWN', name: 'FUTURE', data: Uint8Array.of(9, 8, 7) },
      { type: 'BPMLOCK', locked: true },
    ]);
    // Re-encoding reproduces the exact inner bytes.
    expect(Array.from(dumpMarkers2Inner(m))).toEqual(Array.from(inner));
  });

  const sample: SeratoMarkers2 = {
    entries: [
      { type: 'COLOR', color: 0x99ff99 },
      { type: 'CUE', index: 0, positionMs: 1234, color: 0xcc0000, label: 'Intro' },
      { type: 'CUE', index: 5, positionMs: 98765, color: 0x0000cc, label: '' },
      {
        type: 'LOOP',
        index: 0,
        startMs: 5000,
        endMs: 9000,
        color: 0x27aae1,
        locked: false,
        label: 'loop é',
      },
      { type: 'BPMLOCK', locked: true },
    ],
  };

  it('round-trips the ID3 form with 470-byte allocation', () => {
    const bytes = encodeMarkers2(sample);
    expect(bytes.length).toBe(470);
    expect(bytes[0]).toBe(1);
    expect(bytes[1]).toBe(1);
    expect(bytes[469]).toBe(0);
    expect(decodeMarkers2(bytes)).toEqual(sample);
  });

  it('grows past 470 bytes when needed', () => {
    const big: SeratoMarkers2 = {
      entries: Array.from({ length: 8 }, (_, i) => ({
        type: 'CUE' as const,
        index: i,
        positionMs: i * 1000,
        color: 0xcc0000,
        label: `Long label number ${i} with padding text`,
      })),
    };
    const bytes = encodeMarkers2(big);
    expect(bytes.length).toBeGreaterThan(470);
    expect(decodeMarkers2(bytes)).toEqual(big);
  });

  it('round-trips the MP4/FLAC base64 form', () => {
    const bytes = encodeMarkers2(sample, { format: 'mp4' });
    expect(String.fromCharCode(...bytes)).toMatch(/^[A-Za-z0-9+/\n]+$/);
    expect(decodeMarkers2(bytes)).toEqual(sample);
    expect(decodeMarkers2(String.fromCharCode(...bytes))).toEqual(sample);
  });

  it('treats empty / all-NUL payloads as no entries', () => {
    expect(decodeMarkers2(new Uint8Array(470))).toEqual({ entries: [] });
    expect(decodeMarkers2(new Uint8Array(0))).toEqual({ entries: [] });
  });

  it('rejects unknown payloads', () => {
    expect(() => decodeMarkers2(Uint8Array.of(2, 1, 65))).toThrow();
  });

  it('converts to neutral cues with displayed colors and back', () => {
    const neutral = markers2ToInterop(sample);
    expect(neutral).toEqual({
      trackColor: 0x339933,
      bpmLocked: true,
      cues: [
        { kind: 'hotcue', index: 0, startSec: 1.234, label: 'Intro', color: 0xc02626 },
        { kind: 'hotcue', index: 5, startSec: 98.765, color: 0x173ba2 },
        { kind: 'loop', index: 0, startSec: 5, endSec: 9, label: 'loop é', color: 0x27aae1 },
      ],
    });
    expect(interopToMarkers2(neutral)).toEqual(sample);
  });

  it('keeps unknown entries and loop lock flags from a base tag', () => {
    const base: SeratoMarkers2 = {
      entries: [
        { type: 'LOOP', index: 2, startMs: 0, endMs: 1, color: 0x27aae1, locked: true, label: '' },
        { type: 'UNKNOWN', name: 'FLIP', data: Uint8Array.of(1, 2) },
      ],
    };
    const m = interopToMarkers2(
      {
        cues: [
          { kind: 'loop', index: 2, startSec: 4, endSec: 8 },
          { kind: 'memory', index: -1, startSec: 3 },
          { kind: 'hotcue', index: 1, startSec: 2 },
        ],
      },
      base,
    );
    expect(m.entries).toEqual([
      { type: 'COLOR', color: 0xffffff },
      { type: 'CUE', index: 1, positionMs: 2000, color: 0xcc0000, label: '' },
      {
        type: 'LOOP',
        index: 2,
        startMs: 4000,
        endMs: 8000,
        color: 0x27aae1,
        locked: true,
        label: '',
      },
      { type: 'UNKNOWN', name: 'FLIP', data: Uint8Array.of(1, 2) },
    ]);
  });
});

describe('Serato colors', () => {
  it('converts track colors both ways', () => {
    expect(seratoTrackColorToDisplayed(0xffffff)).toBeUndefined();
    expect(seratoTrackColorToDisplayed(0xff99ff)).toBe(0x993399);
    expect(seratoTrackColorToDisplayed(0x000000)).toBe(0x333333);
    expect(seratoTrackColorToDisplayed(0x999999)).toBe(0x090909);
    for (const c of [0x993399, 0x333333, 0x090909, 0x123456, 0xabcdef]) {
      expect(seratoTrackColorToDisplayed(seratoTrackColorFromDisplayed(c))).toBe(c);
    }
    expect(seratoTrackColorFromDisplayed(undefined)).toBe(0xffffff);
  });

  it('maps hot cue palette colors and passes others through', () => {
    expect(seratoHotcueColorToDisplayed(0xcc0000)).toBe(0xc02626);
    expect(seratoHotcueColorFromDisplayed(0xc02626)).toBe(0xcc0000);
    expect(seratoHotcueColorToDisplayed(0x123456)).toBe(0x123456);
    expect(seratoHotcueColorToDisplayed(0xffffff)).toBeUndefined();
  });
});

describe('Serato BeatGrid', () => {
  function build(markers: Array<[number, number, boolean]>, footer: number): Uint8Array {
    const b = new Uint8Array(6 + markers.length * 8 + 1);
    const dv = new DataView(b.buffer);
    dv.setUint16(0, 0x0100);
    dv.setUint32(2, markers.length);
    markers.forEach(([pos, v, terminal], i) => {
      dv.setFloat32(6 + i * 8, pos);
      if (terminal) dv.setFloat32(10 + i * 8, v);
      else dv.setUint32(10 + i * 8, v);
    });
    b[b.length - 1] = footer;
    return b;
  }

  it('decodes a single terminal marker', () => {
    const g = decodeBeatgrid(build([[0.25, 128, true]], 0x42))!;
    expect(g).toEqual({ markers: [{ positionSec: 0.25, bpm: 128 }], footer: 0x42 });
    expect(beatgridToTempoMarkers(g)).toEqual([{ startSec: 0.25, bpm: 128 }]);
  });

  it('derives non-terminal BPM from the beat span', () => {
    const g = decodeBeatgrid(
      build(
        [
          [0.5, 64, false],
          [30.5, 120, true],
        ],
        7,
      ),
    )!;
    expect(beatgridToTempoMarkers(g)).toEqual([
      { startSec: 0.5, bpm: 128 },
      { startSec: 30.5, bpm: 120 },
    ]);
    expect(tempoMarkersToBeatgrid(beatgridToTempoMarkers(g), 7)).toEqual(g);
  });

  it('round-trips ID3 and MP4 forms byte-exactly / structurally', () => {
    const raw = build(
      [
        [0.5, 64, false],
        [30.5, 120, true],
      ],
      9,
    );
    const g = decodeBeatgrid(raw)!;
    expect(Array.from(encodeBeatgrid(g))).toEqual(Array.from(raw));
    expect(decodeBeatgrid(encodeBeatgrid(g, 'mp4'))).toEqual(g);
  });

  it('returns undefined for empty payloads and throws on bad versions', () => {
    expect(decodeBeatgrid(new Uint8Array(0))).toBeUndefined();
    expect(decodeBeatgrid(build([], 0))).toBeUndefined();
    expect(() => decodeBeatgrid(Uint8Array.of(1, 0, 0, 0, 0, 5, 1, 2))).toThrow(/Truncated/);
  });
});
