import { it, expect } from 'vitest';
import { LibraryDb } from '@dj/db';
import { readPlayer, writePlayer, backup } from './player-usb.js';
import { importInterop, prepared } from './drive-library.js';
import { mkdtemp, mkdir, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const t = {
  location: process.env.TEST_USB_WAV || '/music/Demo.wav',
  title: 'Demo',
  artist: 'Kit',
  bpm: 120,
  beatgrid: [
    { startSec: 0.1, bpm: 120 },
    { startSec: 7, bpm: 125 },
  ],
  cues: [
    { kind: 'hotcue' as const, index: 0, startSec: 1, label: 'first' },
    { kind: 'memory' as const, index: -1, startSec: 2 },
  ],
};
it('preserves imported anchors and unslotted cues until the DJ edits', () => {
  const db = new LibraryDb(':memory:');
  importInterop(db, { tracks: [t], playlists: [] }, 48000);
  const track = prepared(db, db.queryTracks()[0]!.id, 48000);
  expect(track.cues).toEqual(t.cues);
  expect(track.beatgrid).toEqual(t.beatgrid);
  db.close();
});
it.skipIf(!process.env.TEST_USB_WAV)(
  'exports a fresh USB, copies and reads OneLibrary alone',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mocha-player-'));
    try {
      const dest = join(root, 'usb'),
        copy = join(root, 'backup');
      await mkdir(dest);
      await mkdir(copy);
      await writePlayer(dest, [t]);
      await expect(writePlayer(dest, [t])).rejects.toThrow('empty');
      await backup(dest, copy);
      await rename(join(copy, 'PIONEER/rekordbox/export.pdb'), join(root, 'classic'));
      const lib = await readPlayer(copy);
      expect(lib.tracks[0]!.title).toEqual('Demo');
      expect(lib.tracks[0]!.cues[0]!.startSec).toBe(1);
      expect(lib.playlists[0]!.trackLocations).toEqual([lib.tracks[0]!.location]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
