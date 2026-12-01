import { describe, it, expect } from 'vitest';
import * as interop from '../index.js';
import { isRekordboxUsb, joinDrivePath, readRekordboxUsb } from './usb.js';
import { RekordboxPdbError } from './pdb.js';
import type { InteropLibrary } from '../model.js';
import {
  ANLZ1,
  ANLZ2,
  buildFixtureDrive,
  LONG_COMMENT,
  memFs,
  ROOT,
  TRACK1_PATH,
  TRACK2_PATH,
  TRACK3_PATH,
} from './fixture.js';

const L1 = `/media/dj/USB${TRACK1_PATH}`;
const L2 = `/media/dj/USB${TRACK2_PATH}`;
const L3 = `/media/dj/USB${TRACK3_PATH}`;

const expected: InteropLibrary = {
  tracks: [
    {
      location: L1,
      title: 'One More Time',
      artist: 'Daft Punk',
      album: 'Discovery',
      genre: 'House',
      comment: LONG_COMMENT,
      year: 2001,
      rating: 4,
      bpm: 123,
      key: '8A',
      durationSec: 320,
      sampleRate: 44100,
      bitrate: 320,
      color: 0xff0000,
      playCount: 3,
      dateAdded: '2024-03-01',
      firstBeatSec: 0.5,
      beatgrid: [
        { startSec: 0.5, bpm: 123, beatInBar: 1 },
        { startSec: 2.452, bpm: 128, beatInBar: 1 },
      ],
      cues: [
        { kind: 'memory', index: -1, startSec: 0.5 },
        { kind: 'hotcue', index: 0, startSec: 1.964, label: 'Drop', color: 0x28e214 },
        { kind: 'loop', index: 1, startSec: 2.452, endSec: 4.329 },
      ],
    },
    {
      location: L2,
      title: 'Hoppípolla',
      artist: 'Sigur Rós',
      bpm: 80,
      durationSec: 268,
      sampleRate: 48000,
      bitrate: 1411,
      cues: [
        { kind: 'loop', index: -1, startSec: 1, endSec: 3 },
        { kind: 'hotcue', index: 2, startSec: 7 },
      ],
    },
    { location: L3, title: 'No Analysis', cues: [] },
  ],
  playlists: [
    { name: 'Warmup', path: ['Sets'], trackLocations: [L2], kind: 'playlist' },
    { name: 'Friday', path: ['Sets'], trackLocations: [L3, L1], kind: 'playlist' },
    {
      name: 'Big List',
      path: [],
      trackLocations: Array.from({ length: 18 }, (_, i) => [L1, L2, L3][i % 3]!),
      kind: 'playlist',
    },
  ],
};

describe('readRekordboxUsb', () => {
  it('reads a synthetic export into the neutral model', async () => {
    const lib = await readRekordboxUsb(ROOT, memFs(buildFixtureDrive()));
    expect(lib).toEqual(expected);
  });

  it('works with a root without trailing slash and is exported from the package index', async () => {
    const lib = await interop.readRekordboxUsb('/media/dj/USB', memFs(buildFixtureDrive()));
    expect(lib.tracks[0]!.location).toBe(L1);
  });

  it('skips analysis on request', async () => {
    const lib = await readRekordboxUsb(ROOT, memFs(buildFixtureDrive()), { skipAnalysis: true });
    expect(lib.tracks[0]!.cues).toEqual([]);
    expect(lib.tracks[0]!.beatgrid).toBeUndefined();
  });

  it('drops only the analysis of a corrupt ANLZ file and warns', async () => {
    const drive = buildFixtureDrive();
    const key = `/media/dj/USB${ANLZ2}`;
    drive.set(key, drive.get(key)!.subarray(0, 40));
    const warnings: string[] = [];
    const lib = await readRekordboxUsb(ROOT, memFs(drive), { onWarning: (w) => warnings.push(w) });
    expect(lib.tracks[1]!.cues).toEqual([]);
    expect(lib.tracks[1]!.title).toBe('Hoppípolla');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(key);
  });

  it('uses .DAT cues alone when the .EXT is missing', async () => {
    const drive = buildFixtureDrive();
    drive.delete(`/media/dj/USB${ANLZ1.replace('.DAT', '.EXT')}`);
    const lib = await readRekordboxUsb(ROOT, memFs(drive));
    expect(lib.tracks[0]!.cues).toEqual([
      { kind: 'memory', index: -1, startSec: 0.5 },
      { kind: 'hotcue', index: 0, startSec: 1 },
    ]);
  });

  it('throws when there is no export.pdb', async () => {
    await expect(readRekordboxUsb(ROOT, memFs(new Map()))).rejects.toThrow(RekordboxPdbError);
  });

  it('throws a clear error for a truncated export.pdb', async () => {
    const drive = buildFixtureDrive();
    const key = '/media/dj/USB/PIONEER/rekordbox/export.pdb';
    drive.set(key, drive.get(key)!.subarray(0, 5000));
    await expect(readRekordboxUsb(ROOT, memFs(drive))).rejects.toThrow(/export\.pdb is truncated/);
  });
});

describe('isRekordboxUsb', () => {
  it('detects export.pdb and tolerates throwing file systems', async () => {
    expect(await isRekordboxUsb(ROOT, memFs(buildFixtureDrive()))).toBe(true);
    expect(await isRekordboxUsb(ROOT, memFs(new Map()))).toBe(false);
    const throwing = {
      readFile: async () => {
        throw new Error('ENOENT');
      },
    };
    expect(await isRekordboxUsb(ROOT, throwing)).toBe(false);
  });
});

describe('joinDrivePath', () => {
  it('joins POSIX and Windows roots', () => {
    expect(joinDrivePath('/media/USB', '/Contents/a.mp3')).toBe('/media/USB/Contents/a.mp3');
    expect(joinDrivePath('/media/USB/', 'Contents/a.mp3')).toBe('/media/USB/Contents/a.mp3');
    expect(joinDrivePath('E:\\', '/Contents/a.mp3')).toBe('E:/Contents/a.mp3');
    expect(joinDrivePath('E:', '/Contents/a.mp3')).toBe('E:/Contents/a.mp3');
  });
});
