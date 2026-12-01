import { describe, it, expect } from 'vitest';
import { ByteReader, TruncatedDataError } from './bytes.js';
import { parsePdb, readDeviceSqlString, RekordboxPdbError, PDB_PAGE_TYPE } from './pdb.js';
import { buildFixturePdb, LONG_COMMENT, TRACK1_PATH, ANLZ1 } from './fixture.js';
import { buildPdb, deviceSqlString, genreRow, PAGE_SIZE } from './test-builder.js';

describe('DeviceSQL strings', () => {
  it('decodes short ASCII, long ASCII and long UTF-16LE', () => {
    for (const [s, enc] of [
      ['8A', 'short'],
      ['', 'short'],
      ['a'.repeat(126), 'short'],
      ['long ascii', 'longAscii'],
      ['Sigur Rós 日本', 'utf16'],
    ] as const) {
      const b = deviceSqlString(s, enc);
      expect(readDeviceSqlString(new ByteReader(b, 't'), 0)).toBe(s);
    }
    expect(deviceSqlString('8A')[0]).toBe(0x07);
    expect(deviceSqlString('é')[0]).toBe(0x90);
  });

  it('throws a clear error when a string runs past the end', () => {
    const b = deviceSqlString('hello world', 'longAscii').subarray(0, 6);
    expect(() => readDeviceSqlString(new ByteReader(b, 'export.pdb'), 0)).toThrow(TruncatedDataError);
  });
});

describe('parsePdb', () => {
  const db = parsePdb(buildFixturePdb());

  it('reads the header and table list, including unknown table types', () => {
    expect(db.pageSize).toBe(PAGE_SIZE);
    expect(db.tables.map((t) => t.type)).toContain(17);
    expect(db.tables.map((t) => t.type)).toContain(99);
  });

  it('reads lookup tables and honors row presence flags', () => {
    expect([...db.artists]).toEqual([
      [1, 'Daft Punk'],
      [2, 'Sigur Rós'],
    ]);
    expect(db.albums.get(10)).toEqual({ id: 10, artistId: 1, name: 'Discovery' });
    expect(db.genres.get(5)).toBe('House');
    expect(db.keys.get(7)).toBe('8A');
    expect(db.colors.get(2)).toBe('Red');
  });

  it('reads tracks across pages, skipping non-data pages', () => {
    expect(db.tracks.map((t) => t.id)).toEqual([1, 2, 3]);
    const t = db.tracks[0]!;
    expect(t).toMatchObject({
      title: 'One More Time',
      artist: 'Daft Punk',
      album: 'Discovery',
      genre: 'House',
      key: '8A',
      tempo: 12300,
      duration: 320,
      rating: 4,
      colorId: 2,
      sampleRate: 44100,
      sampleDepth: 16,
      bitrate: 320,
      year: 2001,
      playCount: 3,
      trackNumber: 1,
      fileSize: 1234567,
      comment: LONG_COMMENT,
      dateAdded: '2024-03-01',
      filePath: TRACK1_PATH,
      filename: '01 One More Time.mp3',
      analyzePath: ANLZ1,
    });
    expect(db.tracks[1]!.title).toBe('Hoppípolla');
    expect(db.tracks[1]!.artist).toBe('Sigur Rós');
    expect(db.tracks[2]!.title).toBe('No Analysis');
    expect(db.tracks[2]!.artist).toBe('');
  });

  it('reads the playlist tree and ordered entries over several row groups', () => {
    expect(db.playlistTree).toHaveLength(4);
    expect(db.playlistTree.find((n) => n.id === 1)).toEqual({
      id: 1,
      parentId: 0,
      sortOrder: 0,
      isFolder: true,
      name: 'Sets',
    });
    const friday = db.playlistEntries.filter((e) => e.playlistId === 2);
    expect(friday.map((e) => e.trackId)).toEqual([3, 1]);
    expect(db.playlistEntries.filter((e) => e.playlistId === 4)).toHaveLength(19);
  });

  it('throws a clear error on a truncated header', () => {
    const bytes = buildFixturePdb();
    expect(() => parsePdb(bytes.subarray(0, 10))).toThrow(RekordboxPdbError);
    expect(() => parsePdb(bytes.subarray(0, 10))).toThrow(/truncated/);
  });

  it('throws a clear error when a table page lies past the end of the file', () => {
    const bytes = buildFixturePdb();
    const cut = bytes.subarray(0, bytes.length - PAGE_SIZE / 2);
    expect(() => parsePdb(cut)).toThrow(/export\.pdb is truncated: page \d+/);
  });

  it('rejects data that is not a DeviceSQL database', () => {
    expect(() => parsePdb(new Uint8Array(4096))).toThrow(/page size/);
  });

  it('stops a page chain at a page of another type and skips unknown tables', () => {
    const bytes = buildPdb([
      { type: 42, pages: [{ rows: [new Uint8Array([1, 2, 3])] }] },
      {
        type: PDB_PAGE_TYPE.genres,
        pages: [{ rows: [genreRow(1, 'Techno')] }, { rows: [genreRow(2, 'Wrong')], pageType: 9 }],
      },
    ]);
    const d = parsePdb(bytes);
    expect([...d.genres]).toEqual([[1, 'Techno']]);
  });
});
