/**
 * Read a rekordbox USB/SD export (the drive a DJ prepares for CDJs) into the
 * neutral InteropLibrary: tracks from PIONEER/rekordbox/export.pdb plus each
 * track's beat grid and cues from its PIONEER/USBANLZ .DAT/.EXT files, and the
 * playlist tree with folder nesting.
 *
 * File access is injected so this works with node:fs in the Electron main
 * process, the File System Access API in a browser, or an in-memory map in
 * tests.
 */

import type { InteropCue, InteropLibrary, InteropPlaylist, InteropTrack } from '../model.js';
import { normalizePath } from '../paths.js';
import { anlzBeatsToTempoMarkers, anlzToInteropCues, parseAnlz, type AnlzFile } from './anlz.js';
import {
  parsePdb,
  rekordboxColorFromId,
  RekordboxPdbError,
  type PdbDatabase,
  type PdbPlaylistNode,
  type PdbTrack,
} from './pdb.js';

export const REKORDBOX_PDB_PATH = 'PIONEER/rekordbox/export.pdb';

export interface RekordboxUsbFs {
  /** Whole-file read; resolve null (or reject) when the file does not exist. */
  readFile(path: string): Promise<Uint8Array | null>;
}

export interface RekordboxUsbOptions {
  /** Skip reading ANLZ files (no beat grids or cues). Default false. */
  skipAnalysis?: boolean;
  /** Called for non-fatal problems (unreadable/corrupt ANLZ file). */
  onWarning?: (message: string) => void;
  /** Parallel ANLZ reads. Default 8. */
  concurrency?: number;
}

/**
 * Join the drive root and a drive-relative path ("/Contents/x.mp3").
 * Windows roots ("E:\\", "E:") come back with forward slashes.
 */
export function joinDrivePath(root: string, rel: string): string {
  const r = normalizePath(root).replace(/[\\/]+$/, '');
  const p = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  return `${r}/${p}`;
}

async function tryRead(fs: RekordboxUsbFs, path: string): Promise<Uint8Array | null> {
  try {
    return await fs.readFile(path);
  } catch {
    return null;
  }
}

/** True when the drive has a rekordbox device export (PIONEER/rekordbox/export.pdb). */
export async function isRekordboxUsb(root: string, fs: RekordboxUsbFs): Promise<boolean> {
  const bytes = await tryRead(fs, joinDrivePath(root, REKORDBOX_PDB_PATH));
  return bytes !== null;
}

/** .DAT path to its .EXT sibling, keeping the case of the extension. */
function extPath(datPath: string): string | undefined {
  const m = /\.dat$/i.exec(datPath);
  if (!m) return undefined;
  return datPath.slice(0, -4) + (m[0] === '.dat' ? '.ext' : '.EXT');
}

/** Convert a pdb track row (plus optional analysis) to the neutral model. */
export function pdbTrackToInterop(t: PdbTrack, root: string, anlz: readonly AnlzFile[] = []): InteropTrack {
  const out: InteropTrack = { location: joinDrivePath(root, t.filePath), cues: [] };
  if (t.title) out.title = t.title;
  if (t.artist) out.artist = t.artist;
  if (t.album) out.album = t.album;
  if (t.genre) out.genre = t.genre;
  if (t.comment) out.comment = t.comment;
  if (t.year) out.year = t.year;
  if (t.rating) out.rating = Math.min(5, t.rating);
  if (t.tempo) out.bpm = t.tempo / 100;
  if (t.key) out.key = t.key;
  if (t.duration) out.durationSec = t.duration;
  if (t.sampleRate) out.sampleRate = t.sampleRate;
  if (t.bitrate) out.bitrate = t.bitrate;
  const color = rekordboxColorFromId(t.colorId);
  if (color !== undefined) out.color = color;
  if (t.playCount) out.playCount = t.playCount;
  if (t.dateAdded) out.dateAdded = t.dateAdded;

  const beats = anlz.find((f) => f.beats && f.beats.length)?.beats;
  if (beats) {
    const grid = anlzBeatsToTempoMarkers(beats);
    if (grid.length) {
      out.beatgrid = grid;
      out.firstBeatSec = grid[0]!.startSec;
    }
  }
  const cues: InteropCue[] = anlzToInteropCues(anlz);
  out.cues = cues;
  return out;
}

/** Build the playlist list (folders flattened into `path`) from the pdb tree. */
export function pdbPlaylists(db: PdbDatabase, locationById: Map<number, string>): InteropPlaylist[] {
  const children = new Map<number, PdbPlaylistNode[]>();
  for (const n of db.playlistTree) {
    let list = children.get(n.parentId);
    if (!list) children.set(n.parentId, (list = []));
    list.push(n);
  }
  for (const list of children.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);

  const entries = new Map<number, string[]>();
  for (const e of db.playlistEntries) {
    const loc = locationById.get(e.trackId);
    if (loc === undefined) continue;
    let list = entries.get(e.playlistId);
    if (!list) entries.set(e.playlistId, (list = []));
    list.push(loc);
  }

  const out: InteropPlaylist[] = [];
  const visited = new Set<number>();
  const walk = (parentId: number, path: string[]) => {
    for (const n of children.get(parentId) ?? []) {
      if (visited.has(n.id)) continue;
      visited.add(n.id);
      if (n.isFolder) walk(n.id, [...path, n.name]);
      else out.push({ name: n.name, path, trackLocations: entries.get(n.id) ?? [], kind: 'playlist' });
    }
  };
  walk(0, []);
  return out;
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/**
 * Read a mounted rekordbox USB export. `root` is the drive's mount point
 * ("/media/dj/USB", "E:/"). Throws RekordboxPdbError when export.pdb is
 * missing or unreadable; a bad ANLZ file only drops that track's analysis.
 */
export async function readRekordboxUsb(
  root: string,
  fs: RekordboxUsbFs,
  options: RekordboxUsbOptions = {},
): Promise<InteropLibrary> {
  const pdbPath = joinDrivePath(root, REKORDBOX_PDB_PATH);
  const bytes = await tryRead(fs, pdbPath);
  if (!bytes) throw new RekordboxPdbError(`No rekordbox export found: ${pdbPath} is missing`);
  const db = parsePdb(bytes);
  const warn = options.onWarning ?? (() => {});

  const readAnlz = async (t: PdbTrack): Promise<AnlzFile[]> => {
    if (options.skipAnalysis || !t.analyzePath) return [];
    const files: AnlzFile[] = [];
    const ext = extPath(t.analyzePath);
    for (const rel of ext ? [t.analyzePath, ext] : [t.analyzePath]) {
      const path = joinDrivePath(root, rel);
      const data = await tryRead(fs, path);
      if (!data) continue;
      try {
        files.push(parseAnlz(data, path));
      } catch (err) {
        warn(`Skipping ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return files;
  };

  const analyses = await mapPool(db.tracks, options.concurrency ?? 8, readAnlz);
  const tracks = db.tracks.map((t, i) => pdbTrackToInterop(t, root, analyses[i]));
  const locationById = new Map<number, string>();
  db.tracks.forEach((t, i) => locationById.set(t.id, tracks[i]!.location));
  return { tracks, playlists: pdbPlaylists(db, locationById) };
}
