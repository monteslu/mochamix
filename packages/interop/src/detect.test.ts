import { describe, it, expect } from 'vitest';
import { detectFormat } from './detect.js';
import { writeSeratoCrate } from './serato/crate.js';
import { concatBytes, encodeUtf16be, field } from './serato/binary.js';
import * as api from './index.js';

const enc = new TextEncoder();

describe('detectFormat', () => {
  it('sniffs content', () => {
    expect(
      detectFormat(
        'export.xml',
        enc.encode('<?xml version="1.0"?>\n<DJ_PLAYLISTS Version="1.0.0">'),
      ),
    ).toBe('rekordbox-xml');
    expect(detectFormat('anything', '<?xml version="1.0"?><NML VERSION="19">')).toBe('traktor-nml');
    expect(
      detectFormat(
        'Library.xml',
        enc.encode('<?xml version="1.0"?>\n<!DOCTYPE plist PUBLIC "x">\n<plist>'),
      ),
    ).toBe('itunes-xml');
    expect(detectFormat('list.txt', enc.encode('#EXTM3U\n/a.mp3'))).toBe('m3u');
    expect(detectFormat('x', writeSeratoCrate({ trackPaths: [] }))).toBe('serato-crate');
    const db = concatBytes([field('vrsn', encodeUtf16be('2.0/Serato Scratch LIVE Database'))]);
    expect(detectFormat('database V2', db)).toBe('serato-database');
  });

  it('falls back to the file name', () => {
    expect(detectFormat('collection.nml')).toBe('traktor-nml');
    expect(detectFormat('/x/_Serato_/Subcrates/a%%b.crate')).toBe('serato-crate');
    expect(detectFormat('/x/_Serato_/database V2')).toBe('serato-database');
    expect(detectFormat('set.M3U8')).toBe('m3u');
    expect(detectFormat('set.m3u', enc.encode('/a.mp3\n'))).toBe('m3u');
    expect(detectFormat('tracks.csv', enc.encode('location,artist\n'))).toBe('csv');
    expect(detectFormat('iTunes Music Library.xml')).toBe('itunes-xml');
    expect(detectFormat('rekordbox.xml')).toBe('rekordbox-xml');
    expect(detectFormat('notes.txt', 'hello')).toBe('unknown');
    expect(detectFormat('other.xml', '<root/>')).toBe('unknown');
  });
});

describe('index exports', () => {
  it('exposes every parser and writer', () => {
    for (const name of [
      'parseRekordboxXml',
      'writeRekordboxXml',
      'parseTraktorNml',
      'writeTraktorNml',
      'parseSeratoCrate',
      'writeSeratoCrate',
      'parseSeratoDatabase',
      'decodeMarkers2',
      'encodeMarkers2',
      'decodeBeatgrid',
      'encodeBeatgrid',
      'parseItunesXml',
      'parseM3u',
      'writeM3u',
      'parseCsv',
      'writeCsv',
      'detectFormat',
      'secToFrames',
      'framesToSec',
    ]) {
      expect(typeof (api as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('converts between formats through the neutral model', () => {
    const rb = api.parseRekordboxXml(
      api.writeRekordboxXml({
        tracks: [
          {
            location: '/Volumes/USB/a b.mp3',
            title: 'A',
            bpm: 126,
            firstBeatSec: 0.2,
            beatgrid: [{ startSec: 0.2, bpm: 126, meter: '4/4', beatInBar: 1 }],
            cues: [{ kind: 'hotcue', index: 0, startSec: 1.5, label: 'x', color: 0xff0000 }],
          },
        ],
        playlists: [
          { name: 'P', path: ['F'], kind: 'playlist', trackLocations: ['/Volumes/USB/a b.mp3'] },
        ],
      }),
    );
    const tk = api.parseTraktorNml(api.writeTraktorNml(rb));
    expect(tk.tracks[0]).toEqual({
      location: '/Volumes/USB/a b.mp3',
      title: 'A',
      bpm: 126,
      firstBeatSec: 0.2,
      beatgrid: [{ startSec: 0.2, bpm: 126 }],
      cues: [{ kind: 'hotcue', index: 0, startSec: 1.5, label: 'x', color: 0xff0000 }],
    });
    expect(tk.playlists).toEqual(rb.playlists);
  });
});
