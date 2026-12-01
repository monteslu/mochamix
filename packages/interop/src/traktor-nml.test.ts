import { describe, it, expect } from 'vitest';
import {
  parseTraktorNml,
  writeTraktorNml,
  pathToTraktorLocation,
  traktorLocationToPath,
  traktorPrimaryKey,
} from './traktor-nml.js';
import type { InteropLibrary } from './model.js';

const FIXTURE = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<NML VERSION="19"><HEAD COMPANY="www.native-instruments.com" PROGRAM="Traktor"></HEAD>
<MUSICFOLDERS></MUSICFOLDERS>
<COLLECTION ENTRIES="3">
<ENTRY MODIFIED_DATE="2024/2/3" MODIFIED_TIME="100" TITLE="Tune &amp; Co" ARTIST="Someone">
<LOCATION DIR="/:Users/:dj/:Music/:" FILE="tune one.mp3" VOLUME="Macintosh HD" VOLUMEID="Macintosh HD"></LOCATION>
<ALBUM TRACK="2" TITLE="The Album"></ALBUM>
<MODIFICATION_INFO AUTHOR_TYPE="user"></MODIFICATION_INFO>
<INFO BITRATE="320000" GENRE="Techno" COMMENT="peak" KEY="8m" PLAYCOUNT="12" PLAYTIME="361" PLAYTIME_FLOAT="360.75" RANKING="153" IMPORT_DATE="2022/7/4" RELEASE_DATE="2020/1/1" FLAGS="12" FILESIZE="9000"></INFO>
<TEMPO BPM="130.000000" BPM_QUALITY="100.000000"></TEMPO>
<LOUDNESS PEAK_DB="-0.1" PERCEIVED_DB="0" ANALYZED_DB="0"></LOUDNESS>
<MUSICAL_KEY VALUE="16"></MUSICAL_KEY>
<CUE_V2 NAME="AutoGrid" DISPL_ORDER="0" TYPE="4" START="52.5" LEN="0" REPEATS="-1" HOTCUE="0"></CUE_V2>
<CUE_V2 NAME="n.n." DISPL_ORDER="0" TYPE="0" START="52.5" LEN="0" REPEATS="-1" HOTCUE="1"></CUE_V2>
<CUE_V2 NAME="Break" DISPL_ORDER="0" TYPE="0" START="90000" LEN="0" REPEATS="-1" HOTCUE="-1"></CUE_V2>
<CUE_V2 NAME="Roll" DISPL_ORDER="0" TYPE="5" START="120000" LEN="1846.153846" REPEATS="-1" HOTCUE="2" COLOR="#00FF00"></CUE_V2>
<CUE_V2 NAME="n.n." DISPL_ORDER="0" TYPE="3" START="1000" LEN="0" REPEATS="-1" HOTCUE="-1"></CUE_V2>
</ENTRY>
<ENTRY TITLE="Win">
<LOCATION DIR="/:DJ/:Music/:" FILE="w.flac" VOLUME="E:" VOLUMEID="abcd"></LOCATION>
<MUSICAL_KEY VALUE="21"></MUSICAL_KEY>
</ENTRY>
<ENTRY TITLE="Ext">
<LOCATION DIR="/:Sets/:" FILE="e.wav" VOLUME="USB STICK" VOLUMEID="x"></LOCATION>
</ENTRY>
</COLLECTION>
<SETS ENTRIES="0"></SETS>
<PLAYLISTS><NODE TYPE="FOLDER" NAME="$ROOT"><SUBNODES COUNT="2">
<NODE TYPE="PLAYLIST" NAME="Preparation"><PLAYLIST ENTRIES="0" TYPE="LIST" UUID="aaa"></PLAYLIST></NODE>
<NODE TYPE="FOLDER" NAME="Club"><SUBNODES COUNT="1">
<NODE TYPE="PLAYLIST" NAME="Friday"><PLAYLIST ENTRIES="3" TYPE="LIST" UUID="bbb">
<ENTRY><PRIMARYKEY TYPE="TRACK" KEY="E:/:DJ/:Music/:w.flac"></PRIMARYKEY></ENTRY>
<ENTRY><PRIMARYKEY TYPE="TRACK" KEY="Macintosh HD/:Users/:dj/:Music/:tune one.mp3"></PRIMARYKEY></ENTRY>
<ENTRY><PRIMARYKEY TYPE="TRACK" KEY="Other Disk/:not/:in/:collection.mp3"></PRIMARYKEY></ENTRY>
</PLAYLIST></NODE>
</SUBNODES></NODE>
</SUBNODES></NODE></PLAYLISTS>
<INDEXING></INDEXING>
</NML>
`;

describe('Traktor locations', () => {
  it('maps volumes to absolute paths', () => {
    expect(
      traktorLocationToPath({ volume: 'Macintosh HD', dir: '/:Users/:a/:', file: 'x.mp3' }),
    ).toBe('/Users/a/x.mp3');
    expect(traktorLocationToPath({ volume: 'C:', dir: '/:Music/:', file: 'x.mp3' })).toBe(
      'C:/Music/x.mp3',
    );
    expect(traktorLocationToPath({ volume: 'USB', dir: '/:', file: 'x.mp3' })).toBe(
      '/Volumes/USB/x.mp3',
    );
    expect(
      traktorLocationToPath(
        { volume: 'Data', dir: '/:m/:', file: 'x.mp3' },
        { bootVolume: 'Data' },
      ),
    ).toBe('/m/x.mp3');
  });

  it('maps absolute paths to volumes and primary keys', () => {
    const l = pathToTraktorLocation('C:\\Users\\me\\a b.mp3');
    expect(l).toEqual({ volume: 'C:', dir: '/:Users/:me/:', file: 'a b.mp3' });
    expect(traktorPrimaryKey(l)).toBe('C:/:Users/:me/:a b.mp3');
    expect(pathToTraktorLocation('/Volumes/USB/x.mp3')).toEqual({
      volume: 'USB',
      dir: '/:',
      file: 'x.mp3',
    });
    expect(pathToTraktorLocation('/home/me/x.mp3', { bootVolume: 'linux' })).toEqual({
      volume: 'linux',
      dir: '/:home/:me/:',
      file: 'x.mp3',
    });
  });
});

describe('Traktor NML parse', () => {
  const lib = parseTraktorNml(FIXTURE);

  it('reads entries', () => {
    const t = lib.tracks[0]!;
    expect(t).toMatchObject({
      location: '/Users/dj/Music/tune one.mp3',
      title: 'Tune & Co',
      artist: 'Someone',
      album: 'The Album',
      genre: 'Techno',
      comment: 'peak',
      key: '8m',
      playCount: 12,
      rating: 3,
      durationSec: 360.75,
      bitrate: 320,
      dateAdded: '2022-07-04',
      year: 2020,
      bpm: 130,
    });
  });

  it('takes the first beat from the grid marker and maps cue types', () => {
    const t = lib.tracks[0]!;
    expect(t.firstBeatSec).toBe(0.0525);
    expect(t.beatgrid).toEqual([{ startSec: 0.0525, bpm: 130 }]);
    expect(t.cues).toEqual([
      { kind: 'hotcue', index: 1, startSec: 0.0525 },
      { kind: 'memory', index: -1, startSec: 90, label: 'Break' },
      {
        kind: 'loop',
        index: 2,
        startSec: 120,
        endSec: 121.846153846,
        label: 'Roll',
        color: 0x00ff00,
      },
      { kind: 'main', index: -1, startSec: 1 },
    ]);
  });

  it('falls back to MUSICAL_KEY and maps Windows and external volumes', () => {
    expect(lib.tracks[1]).toEqual({
      location: 'E:/DJ/Music/w.flac',
      title: 'Win',
      key: 'Am',
      cues: [],
    });
    expect(lib.tracks[2]!.location).toBe('/Volumes/USB STICK/Sets/e.wav');
  });

  it('reads the playlist tree', () => {
    expect(lib.playlists).toEqual([
      { name: 'Preparation', path: [], kind: 'playlist', trackLocations: [] },
      {
        name: 'Friday',
        path: ['Club'],
        kind: 'playlist',
        trackLocations: [
          'E:/DJ/Music/w.flac',
          '/Users/dj/Music/tune one.mp3',
          '/Volumes/Other Disk/not/in/collection.mp3',
        ],
      },
    ]);
  });
});

describe('Traktor NML write', () => {
  it('round-trips the parsed fixture', () => {
    const lib = parseTraktorNml(FIXTURE);
    // The INFO KEY string wins on parse, so MUSICAL_KEY-only keys come back in standard notation.
    expect(parseTraktorNml(writeTraktorNml(lib))).toEqual(lib);
  });

  it('round-trips a constructed library', () => {
    const lib: InteropLibrary = {
      tracks: [
        {
          location: 'C:/Música/A & "B" <c>.mp3',
          title: 'Ñame',
          artist: "O'Brien",
          album: 'X',
          genre: 'DnB',
          comment: 'c',
          key: 'F#m',
          rating: 2,
          playCount: 1,
          bpm: 174,
          durationSec: 200.5,
          bitrate: 256,
          year: 2001,
          dateAdded: '2024-11-30',
          firstBeatSec: 0.25,
          beatgrid: [{ startSec: 0.25, bpm: 174 }],
          cues: [
            { kind: 'hotcue', index: 0, startSec: 0.25, label: 'In' },
            { kind: 'loop', index: -1, startSec: 10, endSec: 12 },
            { kind: 'intro', index: -1, startSec: 0, endSec: 8 },
            { kind: 'outro', index: -1, startSec: 190 },
          ],
        },
        { location: '/Volumes/Gig Drive/a.mp3', cues: [] },
      ],
      playlists: [
        {
          name: 'A',
          path: ['Folder', 'Sub'],
          kind: 'playlist',
          trackLocations: ['/Volumes/Gig Drive/a.mp3', 'C:/Música/A & "B" <c>.mp3'],
        },
        { name: 'B', path: ['Folder'], kind: 'playlist', trackLocations: [] },
      ],
    };
    const nml = writeTraktorNml(lib);
    expect(nml).toContain('<MUSICAL_KEY VALUE="18">');
    expect(nml).toContain('RANKING="102"');
    expect(nml).toContain('IMPORT_DATE="2024/11/30"');
    expect(parseTraktorNml(nml)).toEqual(lib);
  });
});
