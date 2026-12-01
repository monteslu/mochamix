import { describe, it, expect } from 'vitest';
import { LibraryDb } from '@dj/db';
import { parseRekordboxXml, parseTraktorNml, writeRekordboxXml } from '@dj/interop';
import { importInterop, exportInterop, writeLibraryFile, parseLibraryFile } from './drive-library.js';

const SR = 48000;
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<DJ_PLAYLISTS Version="1.0.0"><PRODUCT Name="rekordbox" Version="7.2.0" Company="AlphaTheta"/>
<COLLECTION Entries="1">
<TRACK TrackID="1" Name="One More Time" Artist="Daft Punk" Album="Discovery" Genre="House" AverageBpm="122.00" Tonality="Am" Rating="204" Comments="peak" TotalTime="320" Location="file://localhost/music/one.mp3">
<TEMPO Inizio="0.250" Bpm="122.00" Metro="4/4" Battito="1"/>
<POSITION_MARK Name="Drop" Type="0" Start="64.000" Num="0" Red="255" Green="0" Blue="0"/>
<POSITION_MARK Name="" Type="4" Start="96.000" End="98.000" Num="1" Red="0" Green="255" Blue="0"/>
<POSITION_MARK Name="" Type="0" Start="0.250" Num="-1"/>
</TRACK>
</COLLECTION>
<PLAYLISTS><NODE Type="0" Name="ROOT" Count="1"><NODE Name="Friday" Type="1" KeyType="0" Entries="1"><TRACK Key="1"/></NODE></NODE></PLAYLISTS>
</DJ_PLAYLISTS>`;

describe('library interchange through the MochaMix DB', () => {
  it('rekordbox XML → DB keeps cues (color, name, loop), locked grid, key, rating, playlist', () => {
    const db = new LibraryDb(':memory:');
    const s = importInterop(db, parseLibraryFile('rekordbox.xml', new TextEncoder().encode(XML), '/'), SR);
    expect(s).toEqual({ tracks: 1, cues: 3, playlists: 1 });
    const t = db.queryTracks()[0]!;
    expect(t).toMatchObject({ title: 'One More Time', bpm: 122, key: '8A', rating: 4, comment: 'peak' });
    expect(t.firstBeatFrame).toBe(0.25 * SR);
    const cues = db.getCues(t.id);
    expect(cues.find((c) => c.type === 1)).toMatchObject({ hotcue: 0, label: 'Drop', color: 0xff0000, position: 64 * SR });
    expect(cues.find((c) => c.type === 4)).toMatchObject({ hotcue: 1, length: 2 * SR });
    expect(cues.find((c) => c.type === 2)).toMatchObject({ position: 0.25 * SR }); // memory cue → main cue
    expect(db.listPlaylists().map((p) => p.name)).toEqual(['Friday']);
  });

  it('DB → rekordbox XML → parse is lossless for hot cues + grid; DB → Traktor NML parses', () => {
    const db = new LibraryDb(':memory:');
    importInterop(db, parseRekordboxXml(XML), SR);
    const out = exportInterop(db, SR);
    const back = parseRekordboxXml(writeRekordboxXml(out));
    const bt = back.tracks[0]!;
    expect(bt.bpm).toBe(122);
    expect(bt.firstBeatSec).toBeCloseTo(0.25, 3);
    expect(bt.cues.find((c) => c.kind === 'hotcue')).toMatchObject({ index: 0, startSec: 64, label: 'Drop', color: 0xff0000 });
    expect(bt.cues.find((c) => c.kind === 'loop')).toMatchObject({ index: 1, startSec: 96, endSec: 98 });
    expect(back.playlists.map((p) => p.name)).toContain('Friday');
    const nml = parseTraktorNml(writeLibraryFile(out, 'traktor-nml'));
    expect(nml.tracks[0]!.cues.some((c) => c.kind === 'hotcue' && c.label === 'Drop')).toBe(true);
  });
});

describe('Open Library JSON through the DB', () => {
  it('DB → mochamix-json → DB keeps cues, grid and playlists', () => {
    const a = new LibraryDb(':memory:');
    importInterop(a, parseRekordboxXml(XML), SR);
    const json = writeLibraryFile(exportInterop(a, SR), 'mochamix-json');
    const b = new LibraryDb(':memory:');
    const s = importInterop(b, parseLibraryFile('lib.mochamix.json', new TextEncoder().encode(json), '/'), SR);
    expect(s.tracks).toBe(1);
    const t = b.queryTracks()[0]!;
    expect(t.bpm).toBe(122);
    expect(b.getCues(t.id).find((c) => c.type === 1)?.label).toBe('Drop');
    expect(b.listPlaylists().map((p) => p.name)).toContain('Friday');
  });
});
