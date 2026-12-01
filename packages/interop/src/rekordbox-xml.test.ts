import { describe, it, expect } from 'vitest';
import { parseRekordboxXml, writeRekordboxXml } from './rekordbox-xml.js';
import type { InteropLibrary } from './model.js';

const FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<DJ_PLAYLISTS Version="1.0.0">
  <PRODUCT Name="rekordbox" Version="6.8.0" Company="AlphaTheta"/>
  <COLLECTION Entries="3">
    <TRACK TrackID="101" Name="Song &amp; Dance" Artist="Artist A" Composer="" Album="Alb" Grouping=""
      Genre="House" Kind="MP3 File" Size="1000" TotalTime="300" DiscNumber="0" TrackNumber="1"
      Year="2021" AverageBpm="124.00" DateAdded="2023-05-01" BitRate="320" SampleRate="44100"
      Comments="nice &lt;one&gt;" PlayCount="7" Rating="204"
      Location="file://localhost/Users/dj/Music/Caf%C3%A9%20Mix.mp3" Remixer="" Tonality="Am"
      Label="" Mix="" Colour="0xFF007F">
      <TEMPO Inizio="0.025" Bpm="124.00" Metro="4/4" Battito="1"/>
      <TEMPO Inizio="60.025" Bpm="125.50" Metro="4/4" Battito="3"/>
      <POSITION_MARK Name="" Type="0" Start="0.025" Num="-1"/>
      <POSITION_MARK Name="Drop" Type="0" Start="32.283" Num="0" Red="40" Green="226" Blue="20"/>
      <POSITION_MARK Name="" Type="4" Start="64.5" End="68.371" Num="1" Red="255" Green="140" Blue="0"/>
      <POSITION_MARK Name="mem loop" Type="4" Start="100" End="104" Num="-1"/>
      <POSITION_MARK Name="" Type="3" Start="0.5" Num="-1"/>
    </TRACK>
    <TRACK TrackID="102" Name="Win Track" Artist="B" Rating="0" PlayCount="0"
      Location="file://localhost/C:/DJ/Tracks/b%20track.wav"/>
    <TRACK TrackID="103" Name="No grid" Location="file://localhost/Volumes/USB/x.aiff" AverageBpm="0.00" Year="0"/>
  </COLLECTION>
  <PLAYLISTS>
    <NODE Type="0" Name="ROOT" Count="2">
      <NODE Name="Top" Type="1" KeyType="0" Entries="2">
        <TRACK Key="102"/>
        <TRACK Key="101"/>
      </NODE>
      <NODE Type="0" Name="Gigs" Count="1">
        <NODE Type="0" Name="2023" Count="1">
          <NODE Name="By Location" Type="1" KeyType="1" Entries="1">
            <TRACK Key="file://localhost/Volumes/USB/x.aiff"/>
          </NODE>
        </NODE>
      </NODE>
    </NODE>
  </PLAYLISTS>
</DJ_PLAYLISTS>
`;

describe('rekordbox XML parse', () => {
  const lib = parseRekordboxXml(FIXTURE);

  it('reads track attributes', () => {
    expect(lib.tracks).toHaveLength(3);
    const t = lib.tracks[0]!;
    expect(t.location).toBe('/Users/dj/Music/Café Mix.mp3');
    expect(t.title).toBe('Song & Dance');
    expect(t.artist).toBe('Artist A');
    expect(t.album).toBe('Alb');
    expect(t.genre).toBe('House');
    expect(t.comment).toBe('nice <one>');
    expect(t.year).toBe(2021);
    expect(t.rating).toBe(4);
    expect(t.bpm).toBe(124);
    expect(t.key).toBe('Am');
    expect(t.durationSec).toBe(300);
    expect(t.sampleRate).toBe(44100);
    expect(t.bitrate).toBe(320);
    expect(t.color).toBe(0xff007f);
    expect(t.playCount).toBe(7);
    expect(t.dateAdded).toBe('2023-05-01');
  });

  it('reads the tempo map', () => {
    const t = lib.tracks[0]!;
    expect(t.firstBeatSec).toBe(0.025);
    expect(t.beatgrid).toEqual([
      { startSec: 0.025, bpm: 124, meter: '4/4', beatInBar: 1 },
      { startSec: 60.025, bpm: 125.5, meter: '4/4', beatInBar: 3 },
    ]);
  });

  it('maps POSITION_MARK types and slots', () => {
    expect(lib.tracks[0]!.cues).toEqual([
      { kind: 'memory', index: -1, startSec: 0.025 },
      { kind: 'hotcue', index: 0, startSec: 32.283, label: 'Drop', color: 0x28e214 },
      { kind: 'loop', index: 1, startSec: 64.5, endSec: 68.371, color: 0xff8c00 },
      { kind: 'loop', index: -1, startSec: 100, endSec: 104, label: 'mem loop' },
      { kind: 'main', index: -1, startSec: 0.5 },
    ]);
  });

  it('handles Windows locations and missing optional fields', () => {
    const w = lib.tracks[1]!;
    expect(w).toEqual({
      location: 'C:/DJ/Tracks/b track.wav',
      title: 'Win Track',
      artist: 'B',
      rating: 0,
      playCount: 0,
      cues: [],
    });
    const n = lib.tracks[2]!;
    expect(n.bpm).toBeUndefined();
    expect(n.year).toBeUndefined();
    expect(n.beatgrid).toBeUndefined();
  });

  it('reads the playlist tree with both key types', () => {
    expect(lib.playlists).toEqual([
      {
        name: 'Top',
        path: [],
        kind: 'playlist',
        trackLocations: ['C:/DJ/Tracks/b track.wav', '/Users/dj/Music/Café Mix.mp3'],
      },
      {
        name: 'By Location',
        path: ['Gigs', '2023'],
        kind: 'playlist',
        trackLocations: ['/Volumes/USB/x.aiff'],
      },
    ]);
  });

  it('rejects other XML', () => {
    expect(() => parseRekordboxXml('<NML/>')).toThrow(/rekordbox/);
  });
});

describe('rekordbox XML write', () => {
  it('round-trips the parsed fixture', () => {
    const lib = parseRekordboxXml(FIXTURE);
    expect(parseRekordboxXml(writeRekordboxXml(lib))).toEqual(lib);
  });

  it('round-trips a constructed library with awkward strings', () => {
    const lib: InteropLibrary = {
      tracks: [
        {
          location: '/Music/A & B/"Quote" <x> ü.mp3',
          title: `It's <loud> & "proud"`,
          artist: 'Ünïcödé 日本',
          comment: 'line1\nline2',
          bpm: 127.98,
          key: '8A',
          rating: 5,
          year: 1999,
          durationSec: 241,
          dateAdded: '2024-01-02',
          firstBeatSec: 0.1,
          beatgrid: [{ startSec: 0.1, bpm: 127.98, meter: '4/4', beatInBar: 1 }],
          cues: [
            { kind: 'hotcue', index: 7, startSec: 1.234567, label: 'A&B', color: 0x123456 },
            { kind: 'intro', index: -1, startSec: 0.1, endSec: 15 },
            { kind: 'outro', index: -1, startSec: 200 },
          ],
        },
        { location: 'D:/Crates/x.flac', cues: [] },
      ],
      playlists: [
        { name: 'Root list', path: [], kind: 'playlist', trackLocations: ['D:/Crates/x.flac'] },
        {
          name: 'Deep',
          path: ['F1', 'F<2>'],
          kind: 'playlist',
          trackLocations: ['/Music/A & B/"Quote" <x> ü.mp3', 'D:/Crates/x.flac'],
        },
        { name: 'Sibling', path: ['F1'], kind: 'playlist', trackLocations: [] },
      ],
    };
    const xml = writeRekordboxXml(lib);
    expect(xml).toContain('Location="file://localhost/D:/Crates/x.flac"');
    expect(xml).toContain('Rating="255"');
    expect(xml).toContain('AverageBpm="127.98"');
    expect(parseRekordboxXml(xml)).toEqual(lib);
  });

  it('adds stub collection entries for playlist tracks missing from the collection', () => {
    const lib: InteropLibrary = {
      tracks: [],
      playlists: [{ name: 'P', path: [], kind: 'playlist', trackLocations: ['/a.mp3', '/a.mp3'] }],
    };
    const back = parseRekordboxXml(writeRekordboxXml(lib));
    expect(back.tracks).toEqual([{ location: '/a.mp3', cues: [] }]);
    expect(back.playlists[0]!.trackLocations).toEqual(['/a.mp3', '/a.mp3']);
  });

  it('writes a single TEMPO from firstBeatSec + bpm when no beatgrid is given', () => {
    const xml = writeRekordboxXml({
      tracks: [{ location: '/a.mp3', bpm: 120, firstBeatSec: 0.5, cues: [] }],
      playlists: [],
    });
    expect(xml).toContain('<TEMPO Inizio="0.5" Bpm="120.00" Metro="4/4" Battito="1"/>');
  });
});
