import { describe, it, expect } from 'vitest';
import { parseM3u, writeM3u } from './m3u.js';
import { parseCsv, parseCsvRows, writeCsv } from './csv.js';
import type { InteropPlaylist, InteropTrack } from './model.js';

describe('M3U', () => {
  it('parses extended M3U with relative, absolute and URL entries', () => {
    const text = [
      '\uFEFF#EXTM3U',
      '#PLAYLIST:Saturday',
      '#EXTINF:215,Artist One - Song One',
      'sub/one.mp3',
      '#EXTINF:-1,Just A Title',
      '../up/two.flac',
      '#EXTINF:100,Ignored Stream',
      'http://example.com/stream.mp3',
      '/abs/three.wav',
      'file:///abs/four%20four.mp3',
      '',
    ].join('\r\n');
    const lib = parseM3u(text, { baseDir: '/music/lists' });
    expect(lib.playlists).toEqual([
      {
        name: 'Saturday',
        path: [],
        kind: 'playlist',
        trackLocations: [
          '/music/lists/sub/one.mp3',
          '/music/up/two.flac',
          '/abs/three.wav',
          '/abs/four four.mp3',
        ],
      },
    ]);
    expect(lib.tracks[0]).toEqual({
      location: '/music/lists/sub/one.mp3',
      durationSec: 215,
      artist: 'Artist One',
      title: 'Song One',
      cues: [],
    });
    expect(lib.tracks[1]).toEqual({
      location: '/music/up/two.flac',
      title: 'Just A Title',
      cues: [],
    });
  });

  it('parses plain M3U with Windows paths', () => {
    const lib = parseM3u('C:\\Music\\a.mp3\nsub\\b.mp3\n', { name: 'Win', baseDir: 'D:\\Lists' });
    expect(lib.playlists[0]!.name).toBe('Win');
    expect(lib.playlists[0]!.trackLocations).toEqual(['C:/Music/a.mp3', 'D:/Lists/sub/b.mp3']);
  });

  const tracks: InteropTrack[] = [
    { location: '/m/a.mp3', artist: 'A', title: 'One', durationSec: 180.4, cues: [] },
    { location: '/m/sub/b.mp3', title: 'Two', cues: [] },
  ];
  const pl: InteropPlaylist = {
    name: 'Set',
    path: [],
    kind: 'playlist',
    trackLocations: ['/m/a.mp3', '/m/sub/b.mp3', '/other/c.mp3'],
  };

  it('writes extended M3U and round-trips', () => {
    const text = writeM3u(pl, tracks);
    expect(text).toBe(
      '#EXTM3U\n#PLAYLIST:Set\n#EXTINF:180,A - One\n/m/a.mp3\n#EXTINF:-1,Two\n/m/sub/b.mp3\n#EXTINF:-1,\n/other/c.mp3\n',
    );
    const back = parseM3u(text);
    expect(back.playlists[0]).toEqual(pl);
    expect(back.tracks[0]).toMatchObject({ artist: 'A', title: 'One', durationSec: 180 });
  });

  it('writes relative paths and plain M3U', () => {
    const text = writeM3u(pl, tracks, { extended: false, relativeTo: '/m/' });
    expect(text).toBe('a.mp3\nsub/b.mp3\n/other/c.mp3\n');
    expect(parseM3u(text, { name: 'Set', baseDir: '/m' }).playlists[0]).toEqual(pl);
  });
});

describe('CSV', () => {
  it('parses quoted cells, embedded newlines and CRLF', () => {
    expect(parseCsvRows('a,b\r\n"x, y","he said ""hi""\nthere"\r\n\r\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'he said "hi"\nthere'],
    ]);
  });

  it('parses a playlist with header aliases and extra columns', () => {
    const csv = [
      'Path,Artist,Title,Album,Genre,BPM,Key,Rating,Unknown',
      '/m/a.mp3,"Smith, J",Song,,House,124.5,Am,4,zzz',
      'file://localhost/C:/m/b%20b.mp3,X,Y,Z,,,,,',
      '/m/a.mp3,,,,,,,,',
    ].join('\n');
    const lib = parseCsv(csv, { name: 'Imported' });
    expect(lib.playlists[0]).toEqual({
      name: 'Imported',
      path: [],
      kind: 'playlist',
      trackLocations: ['/m/a.mp3', 'C:/m/b b.mp3', '/m/a.mp3'],
    });
    expect(lib.tracks).toEqual([
      {
        location: '/m/a.mp3',
        artist: 'Smith, J',
        title: 'Song',
        genre: 'House',
        key: 'Am',
        bpm: 124.5,
        rating: 4,
        cues: [],
      },
      { location: 'C:/m/b b.mp3', artist: 'X', title: 'Y', album: 'Z', cues: [] },
    ]);
  });

  it('requires a location column', () => {
    expect(() => parseCsv('artist,title\na,b\n')).toThrow(/location/);
  });

  it('writes and round-trips', () => {
    const tracks: InteropTrack[] = [
      {
        location: '/m/a "q".mp3',
        artist: 'A, B',
        title: 'T',
        album: 'Al',
        genre: 'G',
        bpm: 128,
        key: '5A',
        cues: [],
      },
      { location: '/m/b.mp3', cues: [] },
    ];
    const pl: InteropPlaylist = {
      name: 'P',
      path: [],
      kind: 'playlist',
      trackLocations: ['/m/a "q".mp3', '/m/b.mp3'],
    };
    const csv = writeCsv(pl, tracks);
    expect(csv.split('\r\n')[0]).toBe('location,artist,title,album,genre,bpm,key');
    expect(csv.split('\r\n')[1]).toBe('"/m/a ""q"".mp3","A, B",T,Al,G,128,5A');
    expect(parseCsv(csv, { name: 'P' })).toEqual({ tracks, playlists: [pl] });
  });
});
