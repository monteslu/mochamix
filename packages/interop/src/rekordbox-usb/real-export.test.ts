/// <reference types="node" />
import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readRekordboxUsb, type RekordboxUsbFs } from './usb.js';
import { parsePdb } from './pdb.js';
import { parseAnlz } from './anlz.js';
import { parseRekordboxXml } from '../rekordbox-xml.js';

/**
 * Real rekordbox exports, not synthetic ones: the test data of the rekordcrate project
 * (github.com/holzhaus/rekordcrate, MPL-2.0): a USB stick exported by rekordbox, an empty
 * export, a 3886-track export.pdb, ANLZ files, and a rekordbox 5.8.6 XML.
 * REKORDCRATE_DATA = that repo's data/ dir (git clone --depth 1). Skipped when not set.
 */
const DATA = process.env.REKORDCRATE_DATA;
const fs = {
  readFile: async (p: string) => {
    try {
      return new Uint8Array(await readFile(p));
    } catch {
      return null;
    }
  },
} as unknown as RekordboxUsbFs;

describe.skipIf(!DATA || !existsSync(DATA ?? ''))('real rekordbox exports (rekordcrate test data)', () => {
  it('a real exported USB stick: tracks, metadata and the ANLZ beatgrid', async () => {
    const lib = await readRekordboxUsb(join(DATA!, 'complete_export', 'demo_tracks'), fs);
    expect(lib.tracks.map((t) => [t.title, t.artist, t.bpm, t.key])).toEqual([
      ['Demo Track 1', 'Loopmasters', 128, 'Fm'],
      ['Demo Track 2', 'Loopmasters', 120, 'Fm'],
    ]);
    const t1 = lib.tracks[0]!;
    expect(t1.durationSec).toBe(172);
    expect(t1.sampleRate).toBe(44100);
    expect(t1.location).toMatch(/Contents\/Loopmasters\/UnknownAlbum\/Demo Track 1\.mp3$/);
    expect(t1.beatgrid?.[0]).toEqual({ startSec: 0.025, bpm: 128, beatInBar: 1 });
  });
  it('the empty export: zero tracks', async () => {
    expect((await readRekordboxUsb(join(DATA!, 'complete_export', 'empty'), fs)).tracks).toHaveLength(0);
  });
  it('a large real export.pdb: 3886 tracks, 104 playlist nodes, 7440 entries', async () => {
    const db = parsePdb(new Uint8Array(await readFile(join(DATA!, 'pdb', 'num_rows', 'export.pdb'))));
    expect(db.tracks).toHaveLength(3886);
    expect(db.playlistTree).toHaveLength(104);
    expect(db.playlistEntries).toHaveLength(7440);
  });
  it('real ANLZ .DAT / .EXT / .2EX files', async () => {
    const dat = parseAnlz(new Uint8Array(await readFile(join(DATA!, 'anlz', 'sweep', 'ANLZ0000.DAT'))));
    expect(dat.path).toBe('/Contents/UnknownArtist/UnknownAlbum/sweep.wav');
    expect(dat.beats).toHaveLength(257);
    for (const f of ['ANLZ0000.EXT', 'ANLZ0000.2EX']) {
      expect(parseAnlz(new Uint8Array(await readFile(join(DATA!, 'anlz', 'sweep', f)))).path).toBe(dat.path);
    }
  });
  it('a real rekordbox 5.8.6 XML collection', async () => {
    const lib = parseRekordboxXml(await readFile(join(DATA!, 'xml', 'database.xml'), 'utf8'));
    expect(lib.tracks.length).toBeGreaterThanOrEqual(6);
    const noise = lib.tracks.find((t) => t.title === 'NOISE')!;
    expect(noise.durationSec).toBe(5);
    expect(noise.location).toMatch(/PRESET ONESHOT\/NOISE\.wav$/);
  });
});
