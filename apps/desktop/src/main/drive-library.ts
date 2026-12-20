import { inside, readPlayer } from './player-usb.js';
import { parseFile } from 'music-metadata';
import { seratoTags } from './serato-tags.js';
/**
 * Read the DJ library on a mounted drive into the neutral @dj/interop model, and import an
 * interop library into the MochaMix database (tracks, tempo/grid, cues with colors/labels,
 * ratings, comments, playlists/crates). Tracks keep their location ON the drive, like
 * Mixxx's device view: they play from the stick while it is mounted.
 */

import { readFile, readdir } from 'node:fs/promises';
import { readSqliteLibrary } from './sqlite-library.js';
import { join } from 'node:path';
import {
  parseSeratoDatabase,
  seratoCrateToPlaylist,
  keyToCamelot,
  secToFrames,
  readRekordboxUsb,
  type InteropLibrary,
  type InteropTrack,
} from '@dj/interop';
import { unnest, withCrateTracks, storedCues, exportTrack } from '../shared/library-files.js';
export { parseLibraryFile, writeLibraryFile, type ExportFormat } from '../shared/library-files.js';
import type { LibraryDb } from '@dj/db';
import type { DjDrive } from '../shared/ipc.js';

async function readBytes(p: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(p));
  } catch {
    return null;
  }
}

async function readSerato(root: string): Promise<InteropLibrary> {
  const dir = join(root, '_Serato_');
  const db = await readBytes(join(dir, 'database V2'));
  const tracks = db ? parseSeratoDatabase(db, root) : [];
  const playlists = [];
  let crates: string[] = [];
  try {
    crates = (await readdir(join(dir, 'Subcrates'))).filter((f) => f.endsWith('.crate'));
  } catch {
    /* no crates */
  }
  for (const f of crates) {
    const bytes = await readBytes(join(dir, 'Subcrates', f));
    if (bytes) playlists.push(seratoCrateToPlaylist(f, bytes, root));
  }
  const lib = withCrateTracks({ tracks, playlists });
  for (const t of lib.tracks)
    try {
      const path = await inside(root, t.location);
      const meta = await parseFile(path, { skipCovers: true });
      const tags = seratoTags(path, Object.values(meta.native).flat());
      if (tags.cues.length || tags.beatgrid?.length) Object.assign(t, tags);
    } catch {
      /* unavailable tracks remain in the crate */
    }
  return lib;
}
/** Read every DJ library on the drive and merge them (tracks de-duplicated by location). */
export async function readDriveLibrary(drive: DjDrive): Promise<InteropLibrary> {
  const parts: InteropLibrary[] = [];
  if (drive.kinds.includes('rekordbox')) {
    parts.push(
      await readRekordboxUsb(
        drive.root,
        { readFile: (p) => readBytes(p) },
        { onWarning: (w) => console.warn('[rekordbox usb]', w) },
      ),
    );
  }
  if (drive.kinds.includes('onelibrary'))
    try {
      parts.push(await readPlayer(drive.root));
    } catch (e) {
      if (!parts.length) throw e;
      console.warn(e);
    }
  if (drive.kinds.includes('serato')) parts.push(await readSerato(drive.root));
  if (drive.kinds.includes('engine')) {
    try {
      parts.push(await readSqliteLibrary(join(drive.root, 'Engine Library', 'Database2', 'm.db')));
    } catch (e) {
      if (!parts.length)
        throw new Error('Cannot read Engine DJ Database2/m.db. ' + String(e), { cause: e });
      console.warn('Engine DJ import skipped', e);
    }
  }
  const byLoc = new Map<string, InteropLibrary['tracks'][number]>();
  for (const p of parts)
    for (const t of p.tracks) {
      const old = byLoc.get(t.location);
      if (!old) byLoc.set(t.location, t);
      else {
        if (!old.cues.length) old.cues = t.cues;
        if (!old.beatgrid?.length) old.beatgrid = t.beatgrid;
      }
    }
  const playlists = new Map<string, InteropLibrary['playlists'][number]>();
  for (const list of parts.flatMap((p) => p.playlists)) {
    const key = JSON.stringify([list.kind, list.path, list.name]);
    const existing = playlists.get(key);
    if (!existing) playlists.set(key, list);
    else if (JSON.stringify(existing.trackLocations) !== JSON.stringify(list.trackLocations))
      playlists.set(key + playlists.size, {
        ...list,
        name: list.name + ' (alternate ' + playlists.size + ')',
      });
  }
  return { tracks: [...byLoc.values()], playlists: [...playlists.values()] };
}

export interface ImportSummary {
  tracks: number;
  cues: number;
  playlists: number;
}

/**
 * Upsert an interop library into the DB. `sampleRate` = the engine rate the app stores
 * grid/cue frames at. `prefix` names the imported playlists (e.g. the drive name).
 * Existing user edits win for fields the source does not carry.
 */
export function importInterop(
  db: LibraryDb,
  lib: InteropLibrary,
  sampleRate: number,
  prefix = '',
): ImportSummary {
  let cueCount = 0;
  const idByLoc = new Map<string, number>();
  for (const t of lib.tracks) {
    const filename = t.location.split('/').pop() ?? t.location;
    const id = db.upsertTrack({
      location: t.location,
      filename,
      artist: t.artist ?? null,
      title: t.title ?? null,
      album: t.album ?? null,
      genre: t.genre ?? null,
      comment: t.comment ?? null,
      year: t.year ? String(t.year) : null,
      duration: t.durationSec ?? null,
      bitrate: t.bitrate ?? null,
      samplerate: t.sampleRate ?? null,
    });
    idByLoc.set(t.location, id);
    const camelot = t.key ? keyToCamelot(t.key) : undefined;
    db.updateTrackMetadata(id, {
      ...(t.rating ? { rating: t.rating } : {}),
      ...(t.color != null ? { color: t.color } : {}),
      ...(camelot ? { key: camelot } : {}),
    });
    const hasGrid = !!db.getSetting('grid:' + id);
    if (!hasGrid && t.bpm && t.bpm > 0) {
      const firstBeat = t.firstBeatSec ?? t.beatgrid?.[0]?.startSec;
      db.setAnalysis(id, {
        bpm: t.bpm,
        ...(firstBeat != null ? { firstBeatFrame: secToFrames(firstBeat, sampleRate) } : {}),
        // The DJ prepared this grid in their own software: don't let re-analysis replace it.
        bpmLocked: 1,
      });
    }
    const rows = storedCues(t, sampleRate);
    if (!hasGrid && t.beatgrid?.length) db.setSetting('grid:' + id, JSON.stringify(t.beatgrid));
    if (rows.length && !db.getCues(id).length) {
      db.setCues(id, rows);
      db.setSetting(
        'originalCues:' + id,
        JSON.stringify({ source: t.cues, saved: db.getCues(id) }),
      );
      cueCount += rows.length;
    }
  }
  let playlists = 0;
  for (const p of lib.playlists) {
    const name = [prefix, ...p.path, p.name].filter(Boolean).join(' / ');
    const ids = p.trackLocations.map((l) => idByLoc.get(l)).filter((x): x is number => x != null);
    if (p.kind === 'crate') {
      const c = db.listCrates().find((x) => x.name === name)?.id ?? db.createCrate(name);
      for (const id of ids) db.addToCrate(c, id);
    } else {
      const existing = db.listPlaylists().find((x) => x.name === name);
      if (existing) db.deletePlaylist(existing.id); // re-import replaces, keeping order exact
      const pl = db.createPlaylist(name);
      for (const id of ids) db.addToPlaylist(pl, id);
    }
    playlists++;
  }
  return { tracks: lib.tracks.length, cues: cueCount, playlists };
}

/** The MochaMix library (or one playlist/crate) as an interop library. */
export function exportInterop(
  db: LibraryDb,
  sampleRate: number,
  scope: { playlistId?: number; crateId?: number } = {},
): InteropLibrary {
  const rows =
    scope.playlistId != null
      ? db.playlistTracks(scope.playlistId)
      : scope.crateId != null
        ? db.crateTracks(scope.crateId)
        : db.queryTracks();
  const seen = new Set<number>();
  const tracks: InteropTrack[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    tracks.push(prepared(db, r.id, sampleRate));
  }
  const playlists: InteropLibrary['playlists'] = [];
  if (scope.playlistId != null || scope.crateId != null) {
    playlists.push({
      name: 'MochaMix export',
      path: [],
      trackLocations: rows.map((r) => r.location),
      kind: 'playlist',
    });
  } else {
    for (const p of db.listPlaylists()) {
      playlists.push({
        ...unnest(p.name),
        trackLocations: db.playlistTracks(p.id).map((t) => t.location),
        kind: 'playlist',
      });
    }
    for (const c of db.listCrates()) {
      playlists.push({
        ...unnest(c.name),
        trackLocations: db.crateTracks(c.id).map((t) => t.location),
        kind: 'crate',
      });
    }
  }
  return { tracks, playlists };
}

export function prepared(db: LibraryDb, id: number, sampleRate: number) {
  const row = db.getTrack(id);
  if (!row) throw Error('Track missing');
  const cues = db.getCues(id),
    track = exportTrack(row, cues, sampleRate);
  const original = JSON.parse(db.getSetting('originalCues:' + id) || 'null');
  if (original && JSON.stringify(original.saved) === JSON.stringify(cues))
    track.cues = original.source;
  const grid = db.getSetting('grid:' + id);
  if (grid) {
    track.beatgrid = JSON.parse(grid);
    if (track.beatgrid?.length) {
      track.bpm = track.beatgrid[0]!.bpm;
      track.firstBeatSec = track.beatgrid[0]!.startSec;
    }
  }
  return track;
}
