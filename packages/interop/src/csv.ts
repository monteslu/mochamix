/**
 * CSV playlists (RFC 4180 quoting). A header row names the columns,
 * case-insensitively; `location` is required. Recognized columns: location
 * (aliases: path, file, filename), artist, title, album, genre, bpm, key,
 * comment, year, rating, duration (seconds). Row order is playlist order.
 */

import type { InteropLibrary, InteropPlaylist, InteropTrack } from './model.js';
import { fmtNum, parseNum } from './model.js';
import { fileUrlToPath } from './paths.js';

export function parseCsvRows(text: string, delimiter = ','): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else cell += c;
      i++;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === delimiter) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (c === '\r' && src[i + 1] === '\n') i++;
    } else cell += c;
    i++;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x !== ''));
}

const ALIASES: Record<string, string> = {
  path: 'location',
  file: 'location',
  filename: 'location',
  name: 'title',
};

export interface CsvParseOptions {
  name?: string;
  path?: string[];
  delimiter?: string;
}

export function parseCsv(text: string, opts: CsvParseOptions = {}): InteropLibrary {
  const rows = parseCsvRows(text, opts.delimiter ?? ',');
  const header = (rows.shift() ?? []).map((h) => {
    const k = h.trim().toLowerCase();
    return ALIASES[k] ?? k;
  });
  const col = (name: string) => header.indexOf(name);
  const iLoc = col('location');
  if (iLoc < 0) throw new Error('CSV has no location column');
  const tracks = new Map<string, InteropTrack>();
  const trackLocations: string[] = [];
  for (const r of rows) {
    const get = (name: string) => {
      const i = col(name);
      const v = i >= 0 ? r[i]?.trim() : undefined;
      return v === '' ? undefined : v;
    };
    const rawLoc = get('location');
    if (!rawLoc) continue;
    const location = /^file:/i.test(rawLoc) ? fileUrlToPath(rawLoc) : rawLoc;
    trackLocations.push(location);
    if (tracks.has(location)) continue;
    const t: InteropTrack = { location, cues: [] };
    for (const k of ['artist', 'title', 'album', 'genre', 'key', 'comment'] as const) {
      const v = get(k);
      if (v !== undefined) t[k] = v;
    }
    const bpm = parseNum(get('bpm'));
    if (bpm) t.bpm = bpm;
    const year = parseNum(get('year'));
    if (year) t.year = year;
    const rating = parseNum(get('rating'));
    if (rating !== undefined) t.rating = rating;
    const dur = parseNum(get('duration'));
    if (dur) t.durationSec = dur;
    tracks.set(location, t);
  }
  const playlist: InteropPlaylist = {
    name: opts.name ?? 'Playlist',
    path: opts.path ?? [],
    trackLocations,
    kind: 'playlist',
  };
  return { tracks: [...tracks.values()], playlists: [playlist] };
}

function quote(v: string): string {
  return /[",\r\n]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export const DEFAULT_CSV_COLUMNS = [
  'location',
  'artist',
  'title',
  'album',
  'genre',
  'bpm',
  'key',
] as const;
export type CsvColumn =
  | (typeof DEFAULT_CSV_COLUMNS)[number]
  | 'comment'
  | 'year'
  | 'rating'
  | 'duration';

export function writeCsv(
  playlist: InteropPlaylist,
  tracks: InteropTrack[] = [],
  columns: readonly CsvColumn[] = DEFAULT_CSV_COLUMNS,
): string {
  const byLoc = new Map(tracks.map((t) => [t.location, t]));
  const lines = [columns.join(',')];
  for (const loc of playlist.trackLocations) {
    const t = byLoc.get(loc);
    const cells = columns.map((c) => {
      switch (c) {
        case 'location':
          return loc;
        case 'bpm':
          return t?.bpm !== undefined ? fmtNum(t.bpm, 3) : '';
        case 'duration':
          return t?.durationSec !== undefined ? fmtNum(t.durationSec, 3) : '';
        case 'year':
        case 'rating':
          return t?.[c] !== undefined ? String(t[c]) : '';
        default:
          return t?.[c] ?? '';
      }
    });
    lines.push(cells.map(quote).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
