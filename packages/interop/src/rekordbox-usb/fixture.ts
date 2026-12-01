/**
 * TEST-ONLY synthetic rekordbox USB drive shared by the rekordbox-usb tests.
 * Not exported from the package index.
 */

import { PDB_PAGE_TYPE as T } from './pdb.js';
import {
  albumRow,
  artistRow,
  artistRowFar,
  buildAnlz,
  buildPdb,
  colorRow,
  genreRow,
  keyRow,
  opaqueTag,
  pco2Tag,
  pcobTag,
  playlistEntryRow,
  playlistTreeRow,
  ppthTag,
  pqtzTag,
  trackRow,
} from './test-builder.js';

export const ROOT = '/media/dj/USB/';
export const LONG_COMMENT = 'x'.repeat(140) + ' long ascii comment';
export const TRACK1_PATH = '/Contents/Daft Punk/Discovery/01 One More Time.mp3';
export const TRACK2_PATH = '/Contents/Sigur Ros/Takk/Hoppipolla.flac';
export const TRACK3_PATH = '/Contents/Unknown/No Analysis.wav';
export const ANLZ1 = '/PIONEER/USBANLZ/P001/00000001/ANLZ0000.DAT';
export const ANLZ2 = '/PIONEER/USBANLZ/P002/00000002/ANLZ0000.DAT';
export const ANLZ3 = '/PIONEER/USBANLZ/P003/00000003/ANLZ0000.DAT';

/** Garbage rows for pages/tables the reader must ignore. */
const junk = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff);

/** 18 entries for "Big List": crosses a 16-row group boundary. */
const bigListTracks = Array.from({ length: 18 }, (_, i) => (i % 3) + 1);

export function buildFixturePdb(): Uint8Array {
  return buildPdb([
    { type: 17, pages: [{ rows: [junk(40), junk(12)] }] }, // unknown_17, skipped
    {
      type: T.artists,
      pages: [
        {
          rows: [
            artistRow(1, 'Daft Punk'),
            artistRowFar(2, 'Sigur Rós'),
            artistRow(3, 'Deleted Artist'),
          ],
          absent: [2],
        },
      ],
    },
    { type: T.albums, pages: [{ rows: [albumRow(10, 1, 'Discovery')] }] },
    { type: T.genres, pages: [{ rows: [genreRow(5, 'House')] }] },
    { type: T.keys, pages: [{ rows: [keyRow(7, '8A')] }] },
    { type: T.colors, pages: [{ rows: [colorRow(1, 'Pink'), colorRow(2, 'Red')] }] },
    {
      type: T.tracks,
      pages: [
        {
          rows: [
            trackRow({
              id: 1,
              title: 'One More Time',
              filePath: TRACK1_PATH,
              analyzePath: ANLZ1,
              artistId: 1,
              albumId: 10,
              genreId: 5,
              keyId: 7,
              colorId: 2,
              tempo: 12300,
              duration: 320,
              rating: 4,
              sampleRate: 44100,
              bitrate: 320,
              year: 2001,
              playCount: 3,
              comment: LONG_COMMENT,
              dateAdded: '2024-03-01',
            }),
            trackRow({
              id: 2,
              title: 'Hoppípolla',
              filePath: TRACK2_PATH,
              analyzePath: ANLZ2,
              artistId: 2,
              tempo: 8000,
              duration: 268,
              sampleRate: 48000,
              bitrate: 1411,
            }),
          ],
        },
        // A "strange" (non-data) page in the chain: its rows must be ignored.
        { rows: [junk(64)], flags: 0x44 },
        {
          rows: [
            trackRow({
              id: 3,
              title: { text: 'No Analysis', enc: 'longAscii' },
              filePath: TRACK3_PATH,
              analyzePath: ANLZ3,
            }),
          ],
        },
      ],
    },
    { type: 99, pages: [{ rows: [junk(100)] }] }, // unknown type, skipped
    {
      type: T.playlistTree,
      pages: [
        {
          rows: [
            playlistTreeRow(2, 1, 1, false, 'Friday'),
            playlistTreeRow(1, 0, 0, true, 'Sets'),
            playlistTreeRow(4, 0, 1, false, 'Big List'),
            playlistTreeRow(3, 1, 0, false, 'Warmup'),
          ],
        },
      ],
    },
    {
      type: T.playlistEntries,
      pages: [
        {
          rows: [
            playlistEntryRow(2, 1, 2),
            playlistEntryRow(1, 3, 2),
            playlistEntryRow(1, 2, 3),
            ...bigListTracks.map((t, i) => playlistEntryRow(i + 1, t, 4)),
            playlistEntryRow(19, 99, 4), // unknown track id: dropped
          ],
        },
      ],
    },
  ]);
}

export const TRACK1_BEATS = [
  { beatInBar: 1, tempo: 12300, timeMs: 500 },
  { beatInBar: 2, tempo: 12300, timeMs: 988 },
  { beatInBar: 3, tempo: 12300, timeMs: 1476 },
  { beatInBar: 4, tempo: 12300, timeMs: 1964 },
  { beatInBar: 1, tempo: 12800, timeMs: 2452 },
  { beatInBar: 2, tempo: 12800, timeMs: 2921 },
];

export function buildFixtureAnlz1Dat(): Uint8Array {
  return buildAnlz([
    ppthTag(TRACK1_PATH),
    opaqueTag('PVBR', 1604),
    pqtzTag(TRACK1_BEATS),
    opaqueTag('PWAV', 400),
    pcobTag(1, [{ hotCue: 1, type: 1, timeMs: 1000 }]), // superseded by PCO2 in .EXT
    pcobTag(0, [{ hotCue: 0, type: 1, timeMs: 500 }]), // memory cue, no PCO2 memory list
  ]);
}

export function buildFixtureAnlz1Ext(): Uint8Array {
  return buildAnlz([
    ppthTag(TRACK1_PATH),
    opaqueTag('PWV3', 300),
    pco2Tag(1, [
      { hotCue: 1, type: 1, timeMs: 1964, comment: 'Drop', colorCode: 0x22, rgb: [0x28, 0xe2, 0x14] },
      { hotCue: 2, type: 2, timeMs: 2452, loopTimeMs: 4329, loopBeats: [4, 1] },
    ]),
    pco2Tag(0, []),
  ]);
}

export function buildFixtureAnlz2Dat(): Uint8Array {
  return buildAnlz([
    ppthTag(TRACK2_PATH),
    pcobTag(1, [{ hotCue: 3, type: 1, timeMs: 7000 }]),
    pcobTag(0, [{ hotCue: 0, type: 2, timeMs: 1000, loopTimeMs: 3000 }]),
  ]);
}

/** In-memory drive: absolute path to bytes. */
export function buildFixtureDrive(root = ROOT): Map<string, Uint8Array> {
  const base = root.replace(/\/+$/, '');
  return new Map([
    [`${base}/PIONEER/rekordbox/export.pdb`, buildFixturePdb()],
    [`${base}${ANLZ1}`, buildFixtureAnlz1Dat()],
    [`${base}${ANLZ1.replace('.DAT', '.EXT')}`, buildFixtureAnlz1Ext()],
    [`${base}${ANLZ2}`, buildFixtureAnlz2Dat()],
  ]);
}

export function memFs(files: Map<string, Uint8Array>) {
  return {
    async readFile(path: string): Promise<Uint8Array | null> {
      return files.get(path) ?? null;
    },
  };
}
