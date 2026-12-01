/**
 * Reader for rekordbox's DeviceSQL export database (PIONEER/rekordbox/export.pdb),
 * the file rekordbox writes to a USB/SD drive prepared for CDJs/XDJs.
 *
 * Layout (all little-endian), per Deep Symmetry's crate-digger rekordbox_pdb.ksy:
 *
 * - Page 0 starts with the file header: page size, table count, then one
 *   16-byte descriptor per table (type, empty candidate, first page, last page).
 * - Each table is a linked list of fixed-size pages. A page has a 40-byte
 *   header (index, type, next page, row counts, flags) followed by a heap.
 * - Rows live in the heap and are located by a row index that grows backwards
 *   from the end of the page in groups of 16: per group, a u16 presence bit
 *   mask and up to 16 u16 row offsets (relative to the heap start).
 * - Rows have a fixed-size struct per table type and point at variable-length
 *   DeviceSQL strings by offset relative to the row start.
 * - Pages with flag bit 0x40 set ("strange" pages) carry no rows and are skipped.
 */

import { ByteReader, decodeAscii, decodeUtf16 } from './bytes.js';

export class RekordboxPdbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RekordboxPdbError';
  }
}

/** Table/page type ids from the page_type enum. */
export const PDB_PAGE_TYPE = {
  tracks: 0,
  genres: 1,
  artists: 2,
  albums: 3,
  labels: 4,
  keys: 5,
  colors: 6,
  playlistTree: 7,
  playlistEntries: 8,
  historyPlaylists: 11,
  historyEntries: 12,
  artwork: 13,
  columns: 16,
  history: 19,
} as const;

/** Size of the page header; the row heap starts right after it. */
export const PDB_PAGE_HEADER_SIZE = 0x28;
/** Size of one row group in the backwards-growing row index. */
export const PDB_ROW_GROUP_SIZE = 0x24;
/** Fixed part of a track row, up to and including the 21 string offsets. */
export const PDB_TRACK_ROW_SIZE = 0x5e + 21 * 2;

export interface PdbTrack {
  id: number;
  title: string;
  /** Resolved via artistId (empty when unknown). */
  artist: string;
  album: string;
  genre: string;
  key: string;
  label: string;
  remixer: string;
  composer: string;
  originalArtist: string;
  artistId: number;
  albumId: number;
  genreId: number;
  keyId: number;
  labelId: number;
  remixerId: number;
  composerId: number;
  originalArtistId: number;
  artworkId: number;
  colorId: number;
  /** BPM multiplied by 100. */
  tempo: number;
  /** Seconds. */
  duration: number;
  /** 0..5 stars. */
  rating: number;
  sampleRate: number;
  sampleDepth: number;
  /** kbps. */
  bitrate: number;
  fileSize: number;
  trackNumber: number;
  discNumber: number;
  year: number;
  playCount: number;
  comment: string;
  /** Path of the audio file relative to the drive root, e.g. "/Contents/a/b.mp3". */
  filePath: string;
  filename: string;
  /** Path of the ANLZ .DAT file relative to the drive root. */
  analyzePath: string;
  analyzeDate: string;
  dateAdded: string;
  releaseDate: string;
  mixName: string;
  isrc: string;
  message: string;
  autoloadHotCues: boolean;
}

export interface PdbAlbum {
  id: number;
  name: string;
  artistId: number;
}

export interface PdbPlaylistNode {
  id: number;
  /** 0 = root. */
  parentId: number;
  sortOrder: number;
  isFolder: boolean;
  name: string;
}

export interface PdbPlaylistEntry {
  entryIndex: number;
  trackId: number;
  playlistId: number;
}

export interface PdbTableInfo {
  type: number;
  firstPage: number;
  lastPage: number;
}

export interface PdbDatabase {
  pageSize: number;
  tables: PdbTableInfo[];
  tracks: PdbTrack[];
  artists: Map<number, string>;
  albums: Map<number, PdbAlbum>;
  genres: Map<number, string>;
  keys: Map<number, string>;
  labels: Map<number, string>;
  colors: Map<number, string>;
  artwork: Map<number, string>;
  playlistTree: PdbPlaylistNode[];
  playlistEntries: PdbPlaylistEntry[];
  historyPlaylists: Map<number, string>;
  historyEntries: PdbPlaylistEntry[];
}

/**
 * Read a DeviceSQL string at an absolute offset. Encodings:
 * - 0x40: long ASCII, u16 total length (header included), 1 pad byte, text.
 * - 0x90: long UTF-16LE, same header, text in UTF-16LE.
 * - otherwise short ASCII: the byte is ((len + 1) << 1) | 1, text follows.
 */
export function readDeviceSqlString(r: ByteReader, offset: number): string {
  const kind = r.u8(offset, 'DeviceSQL string kind');
  if (kind === 0x40 || kind === 0x90) {
    const len = r.u16le(offset + 1, 'DeviceSQL long string length');
    if (len < 4) return '';
    const body = r.slice(offset + 4, len - 4, 'DeviceSQL long string body');
    return kind === 0x90 ? decodeUtf16(body, true) : decodeAscii(body);
  }
  const len = kind >> 1;
  if (len <= 1) return '';
  return decodeAscii(r.slice(offset + 1, len - 1, 'DeviceSQL short string body'));
}

interface RowVisitor {
  (rowStart: number, pageStart: number): void;
}

function readHeader(r: ByteReader): { pageSize: number; tables: PdbTableInfo[] } {
  if (r.length < 28) {
    throw new RekordboxPdbError(
      `export.pdb is truncated: the file header needs at least 28 bytes, got ${r.length}`,
    );
  }
  const pageSize = r.u32le(4);
  const numTables = r.u32le(8);
  if (pageSize < 0x100 || pageSize > 0x100000 || pageSize % 4 !== 0) {
    throw new RekordboxPdbError(
      `export.pdb has an implausible page size ${pageSize}; not a rekordbox DeviceSQL database`,
    );
  }
  if (numTables > 1024) {
    throw new RekordboxPdbError(`export.pdb claims ${numTables} tables; not a rekordbox DeviceSQL database`);
  }
  const need = 28 + numTables * 16;
  if (r.length < need) {
    throw new RekordboxPdbError(
      `export.pdb is truncated: ${numTables} table descriptors need ${need} bytes, got ${r.length}`,
    );
  }
  const tables: PdbTableInfo[] = [];
  for (let i = 0; i < numTables; i++) {
    const o = 28 + i * 16;
    tables.push({ type: r.u32le(o), firstPage: r.u32le(o + 8), lastPage: r.u32le(o + 12) });
  }
  return { pageSize, tables };
}

/**
 * Walk a table's page chain and call `visit` for every present row on every
 * data page. Stops at the table's last page, at a page whose type differs
 * from the table's (per the spec, that means the chain left the table), or on
 * a cycle. A page that lies past the end of the file throws.
 */
function walkTable(r: ByteReader, pageSize: number, table: PdbTableInfo, visit: RowVisitor): void {
  const seen = new Set<number>();
  let index = table.firstPage;
  for (;;) {
    if (seen.has(index)) break;
    seen.add(index);
    const pageStart = index * pageSize;
    if (pageStart + pageSize > r.length) {
      throw new RekordboxPdbError(
        `export.pdb is truncated: page ${index} of table type ${table.type} spans bytes ${pageStart}..${pageStart + pageSize} but the file is ${r.length} bytes`,
      );
    }
    const pageType = r.u32le(pageStart + 8);
    if (pageType !== table.type) break;
    const nextPage = r.u32le(pageStart + 12);
    const rowBits = r.u8(pageStart + 24) | (r.u8(pageStart + 25) << 8) | (r.u8(pageStart + 26) << 16);
    const numRows = rowBits & 0x1fff;
    const pageFlags = r.u8(pageStart + 27);
    const isDataPage = (pageFlags & 0x40) === 0;
    if (isDataPage && numRows > 0) {
      const heapStart = pageStart + PDB_PAGE_HEADER_SIZE;
      const pageEnd = pageStart + pageSize;
      const numGroups = Math.ceil(numRows / 16);
      for (let g = 0; g < numGroups; g++) {
        const base = pageEnd - g * PDB_ROW_GROUP_SIZE;
        if (base - PDB_ROW_GROUP_SIZE < heapStart) break;
        const present = r.u16le(base - 4);
        for (let i = 0; i < 16; i++) {
          if (((present >> i) & 1) === 0) continue;
          const ofs = r.u16le(base - 6 - 2 * i);
          const rowStart = heapStart + ofs;
          // A row offset outside the heap is corruption; skip that row only.
          if (rowStart >= pageEnd) continue;
          visit(rowStart, pageStart);
        }
      }
    }
    if (index === table.lastPage) break;
    index = nextPage;
  }
}

function readTrack(r: ByteReader, o: number): PdbTrack {
  r.check(o, PDB_TRACK_ROW_SIZE, 'track row');
  const str = (i: number) => readDeviceSqlString(r, o + r.u16le(o + 0x5e + i * 2));
  return {
    id: r.u32le(o + 72),
    title: str(17),
    artist: '',
    album: '',
    genre: '',
    key: '',
    label: '',
    remixer: '',
    composer: '',
    originalArtist: '',
    artistId: r.u32le(o + 68),
    albumId: r.u32le(o + 64),
    genreId: r.u32le(o + 60),
    keyId: r.u32le(o + 32),
    labelId: r.u32le(o + 40),
    remixerId: r.u32le(o + 44),
    composerId: r.u32le(o + 12),
    originalArtistId: r.u32le(o + 36),
    artworkId: r.u32le(o + 28),
    colorId: r.u8(o + 88),
    tempo: r.u32le(o + 56),
    duration: r.u16le(o + 84),
    rating: r.u8(o + 89),
    sampleRate: r.u32le(o + 8),
    sampleDepth: r.u16le(o + 82),
    bitrate: r.u32le(o + 48),
    fileSize: r.u32le(o + 16),
    trackNumber: r.u32le(o + 52),
    discNumber: r.u16le(o + 76),
    year: r.u16le(o + 80),
    playCount: r.u16le(o + 78),
    isrc: str(0),
    message: str(5),
    autoloadHotCues: str(7) === 'ON',
    dateAdded: str(10),
    releaseDate: str(11),
    mixName: str(12),
    analyzePath: str(14),
    analyzeDate: str(15),
    comment: str(16),
    filename: str(19),
    filePath: str(20),
  };
}

/** Parse export.pdb bytes into its tables. Track name fields are resolved. */
export function parsePdb(bytes: Uint8Array): PdbDatabase {
  const r = new ByteReader(bytes, 'export.pdb');
  const { pageSize, tables } = readHeader(r);
  const db: PdbDatabase = {
    pageSize,
    tables,
    tracks: [],
    artists: new Map(),
    albums: new Map(),
    genres: new Map(),
    keys: new Map(),
    labels: new Map(),
    colors: new Map(),
    artwork: new Map(),
    playlistTree: [],
    playlistEntries: [],
    historyPlaylists: new Map(),
    historyEntries: [],
  };

  for (const table of tables) {
    let visit: RowVisitor | undefined;
    switch (table.type) {
      case PDB_PAGE_TYPE.tracks:
        visit = (o) => db.tracks.push(readTrack(r, o));
        break;
      case PDB_PAGE_TYPE.genres:
        visit = (o) => db.genres.set(r.u32le(o), readDeviceSqlString(r, o + 4));
        break;
      case PDB_PAGE_TYPE.labels:
        visit = (o) => db.labels.set(r.u32le(o), readDeviceSqlString(r, o + 4));
        break;
      case PDB_PAGE_TYPE.keys:
        visit = (o) => db.keys.set(r.u32le(o), readDeviceSqlString(r, o + 8));
        break;
      case PDB_PAGE_TYPE.colors:
        visit = (o) => db.colors.set(r.u16le(o + 5), readDeviceSqlString(r, o + 8));
        break;
      case PDB_PAGE_TYPE.artwork:
        visit = (o) => db.artwork.set(r.u32le(o), readDeviceSqlString(r, o + 4));
        break;
      case PDB_PAGE_TYPE.artists:
        visit = (o) => {
          const subtype = r.u16le(o);
          // Subtype 0x64 stores a 2-byte "far" name offset at 0x0a.
          const ofs = subtype === 0x64 ? r.u16le(o + 0x0a) : r.u8(o + 9);
          db.artists.set(r.u32le(o + 4), readDeviceSqlString(r, o + ofs));
        };
        break;
      case PDB_PAGE_TYPE.albums:
        visit = (o) => {
          const subtype = r.u16le(o);
          // Newer crate-digger revisions document subtype 0x84 with a far
          // u16 name offset at 0x16, mirroring the artist row's 0x64 case.
          const ofs = subtype === 0x84 ? r.u16le(o + 0x16) : r.u8(o + 21);
          const id = r.u32le(o + 12);
          db.albums.set(id, { id, artistId: r.u32le(o + 8), name: readDeviceSqlString(r, o + ofs) });
        };
        break;
      case PDB_PAGE_TYPE.playlistTree:
        visit = (o) =>
          db.playlistTree.push({
            parentId: r.u32le(o),
            sortOrder: r.u32le(o + 8),
            id: r.u32le(o + 12),
            isFolder: r.u32le(o + 16) !== 0,
            name: readDeviceSqlString(r, o + 20),
          });
        break;
      case PDB_PAGE_TYPE.playlistEntries:
        visit = (o) =>
          db.playlistEntries.push({
            entryIndex: r.u32le(o),
            trackId: r.u32le(o + 4),
            playlistId: r.u32le(o + 8),
          });
        break;
      case PDB_PAGE_TYPE.historyPlaylists:
        visit = (o) => db.historyPlaylists.set(r.u32le(o), readDeviceSqlString(r, o + 4));
        break;
      case PDB_PAGE_TYPE.historyEntries:
        visit = (o) =>
          db.historyEntries.push({
            trackId: r.u32le(o),
            playlistId: r.u32le(o + 4),
            entryIndex: r.u32le(o + 8),
          });
        break;
      default:
        // Unknown/unused table types (columns, history sync, unknown_9...) are skipped.
        break;
    }
    if (visit) walkTable(r, pageSize, table, visit);
  }

  const name = (m: Map<number, string>, id: number) => (id ? (m.get(id) ?? '') : '');
  for (const t of db.tracks) {
    t.artist = name(db.artists, t.artistId);
    t.album = t.albumId ? (db.albums.get(t.albumId)?.name ?? '') : '';
    t.genre = name(db.genres, t.genreId);
    t.key = name(db.keys, t.keyId);
    t.label = name(db.labels, t.labelId);
    t.remixer = name(db.artists, t.remixerId);
    t.composer = name(db.artists, t.composerId);
    t.originalArtist = name(db.artists, t.originalArtistId);
  }
  db.playlistEntries.sort((a, b) => a.playlistId - b.playlistId || a.entryIndex - b.entryIndex);
  db.historyEntries.sort((a, b) => a.playlistId - b.playlistId || a.entryIndex - b.entryIndex);
  return db;
}

/**
 * rekordbox's fixed track/memory-cue color palette, keyed by color id (the
 * colors table only stores names). Values match the Colour attribute
 * rekordbox writes in its XML export, so USB and XML imports agree.
 */
export const REKORDBOX_COLOR_PALETTE: Readonly<Record<number, number>> = {
  1: 0xff007f, // Pink
  2: 0xff0000, // Red
  3: 0xffa500, // Orange
  4: 0xffff00, // Yellow
  5: 0x00ff00, // Green
  6: 0x25fde9, // Aqua
  7: 0x0000ff, // Blue
  8: 0x660099, // Purple
};

export function rekordboxColorFromId(id: number): number | undefined {
  return REKORDBOX_COLOR_PALETTE[id];
}
