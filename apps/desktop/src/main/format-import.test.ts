import { it, expect } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { LibraryDb } from '@dj/db';
import { writeSeratoCrate, encodeMarkers2, interopToMarkers2, encodeBeatgrid } from '@dj/interop';
import { seratoTags } from './serato-tags.js';
import { parseLibraryFile, importInterop, readDriveLibrary } from './drive-library.js';
import { readSqliteLibrary } from './sqlite-library.js';

it('keeps standalone crate members even without database V2', () => {
  const lib = parseLibraryFile(
    'Party.crate',
    writeSeratoCrate({ trackPaths: ['Music/b.mp3', 'Music/a.mp3'] }),
    '/mnt/USB/_Serato_/Subcrates',
  );
  expect(lib.tracks.map((t) => t.location)).toEqual([
    '/mnt/USB/Music/b.mp3',
    '/mnt/USB/Music/a.mp3',
  ]);
  const db = new LibraryDb(':memory:');
  importInterop(db, lib, 48000);
  expect(db.crateTracks(db.listCrates()[0]!.id)).toHaveLength(2);
  db.close();
});
it('reads Serato GEOB markers and grid', () => {
  const markers = encodeMarkers2(
    interopToMarkers2({ cues: [{ kind: 'hotcue', index: 1, label: 'Break', startSec: 2 }] }),
  );
  const grid = encodeBeatgrid({ markers: [{ positionSec: 0.5, bpm: 120 }], footer: 0 });
  expect(
    seratoTags('a.mp3', [
      { id: 'GEOB', value: { description: 'Serato Markers2', data: markers } },
      { id: 'GEOB', value: { description: 'Serato BeatGrid', data: grid } },
    ]),
  ).toMatchObject({
    bpm: 120,
    firstBeatSec: 0.5,
    cues: [{ label: 'Break', index: 1, startSec: 2 }],
  });
});
it('imports VirtualDJ timing and preserves collisions, memory cues and loops', () => {
  const lib = parseLibraryFile(
    'database.xml',
    new TextEncoder().encode(
      `<VirtualDJ_Database><Song FilePath="/song.wav"><Tags Author="Blue" Title="A"/><Scan Bpm="0.5"/><Poi Type="beatgrid" Pos="0.25"/><Poi Type="cue" Pos="2"/><Poi Type="cue" Pos="4"/><Poi Type="cue" Pos="6" Num="1"/><Poi Type="loop" Pos="8" Size="4" Num="1"/></Song></VirtualDJ_Database>`,
    ),
    '/',
  );
  expect(lib.tracks[0]).toMatchObject({ artist: 'Blue', bpm: 120, firstBeatSec: 0.25 });
  const db = new LibraryDb(':memory:');
  expect(importInterop(db, lib, 48000).cues).toBe(4);
  expect(db.getCues(db.queryTracks()[0]!.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 4, length: 96000, hotcue: 2 }),
      expect.objectContaining({ type: 2, position: 96000 }),
    ]),
  );
  db.close();
});
async function fixture(sql: string, test: (root: string, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mmdb-'));
  try {
    const dbdir = join(dir, 'Engine Library', 'Database2');
    mkdirSync(dbdir, { recursive: true });
    const file = join(dbdir, 'm.db');
    const db = new DatabaseSync(file);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    await test(dir, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
it('reads nested Engine playlists in linked order from a mounted drive', () =>
  fixture(
    `
 CREATE TABLE Track(id,path,title,artist,album,genre,bpmAnalyzed,bpm);
 INSERT INTO Track VALUES(1,'../a','A','','','',128,0),(2,'../b','B','','','',0,122);
 CREATE TABLE Playlist(id,title,parentListId); INSERT INTO Playlist VALUES(10,'Sets',0),(11,'Party',10);
 CREATE TABLE PlaylistEntity(id,listId,trackId,nextEntityId);
 INSERT INTO PlaylistEntity VALUES(1,11,1,0),(2,11,2,1);`,
    async (root) => {
      const lib = await readDriveLibrary({ root, kinds: ['engine'], name: 'test' });
      expect(lib.playlists[0]).toMatchObject({
        name: 'Party',
        path: ['Sets'],
        trackLocations: [root + '/b', root + '/a'],
      });
      expect(lib.tracks[0]?.bpm).toBe(128);
    },
  ));
it('reads Mixxx source stereo samples, crates and playlists', () =>
  fixture(
    `
 CREATE TABLE library(id,location,title,artist,album,genre,bpm,samplerate,duration,key,rating,mixxx_deleted);
 INSERT INTO library VALUES(1,2,'Blue','','','',120,44100,180,'Am',4,0);
 CREATE TABLE track_locations(id,location);INSERT INTO track_locations VALUES(2,'/song.wav');
 CREATE TABLE cues(track_id,type,position,length,hotcue,label,color);
 INSERT INTO cues VALUES(1,4,88200,176400,2,'loop',42);
 CREATE TABLE Playlists(id,name,hidden);INSERT INTO Playlists VALUES(4,'Set',0);
 CREATE TABLE PlaylistTracks(playlist_id,track_id,position);INSERT INTO PlaylistTracks VALUES(4,1,0);
 CREATE TABLE crates(id,name);INSERT INTO crates VALUES(5,'Box');
 CREATE TABLE crate_tracks(crate_id,track_id);INSERT INTO crate_tracks VALUES(5,1);`,
    async (_, file) => {
      const lib = await readSqliteLibrary(file);
      expect(lib.tracks[0]?.cues[0]).toMatchObject({ kind: 'loop', startSec: 1, endSec: 3 });
      expect(lib.playlists.map((p) => p.name)).toEqual(['Set', 'Box']);
    },
  ));
