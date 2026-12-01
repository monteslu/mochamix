/**
 * Read the DJ library on a mounted drive into the neutral @dj/interop model, and import an
 * interop library into the MochaMix database (tracks, tempo/grid, cues with colors/labels,
 * ratings, comments, playlists/crates). Tracks keep their location ON the drive, like
 * Mixxx's device view: they play from the stick while it is mounted.
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseSeratoDatabase,
  seratoCrateToPlaylist,
  keyToCamelot,
  CUE_KIND_TO_CUE_TYPE,
  secToFrames,
  readRekordboxUsb,
  parseOpenLibrary,
  writeOpenLibrary,
  detectFormat,
  parseRekordboxXml,
  writeRekordboxXml,
  parseTraktorNml,
  writeTraktorNml,
  parseItunesXml,
  parseM3u,
  writeM3u,
  parseCsv,
  writeCsv,
  type InteropLibrary,
  type InteropTrack,
  type InteropCue,
} from '@dj/interop';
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
  return { tracks, playlists };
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
  if (drive.kinds.includes('serato')) parts.push(await readSerato(drive.root));
  const byLoc = new Map<string, InteropLibrary['tracks'][number]>();
  for (const p of parts) for (const t of p.tracks) if (!byLoc.has(t.location)) byLoc.set(t.location, t);
  return { tracks: [...byLoc.values()], playlists: parts.flatMap((p) => p.playlists) };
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
export function importInterop(db: LibraryDb, lib: InteropLibrary, sampleRate: number, prefix = ''): ImportSummary {
  let cueCount = 0;
  const idByLoc = new Map<string, number>();
  for (const t of lib.tracks) {
    // rekordbox has no explicit main cue: like Mixxx, the earliest memory cue becomes it.
    if (!t.cues.some((c) => c.kind === 'main')) {
      const first = t.cues.filter((c) => c.kind === 'memory').sort((a, b) => a.startSec - b.startSec)[0];
      if (first) t.cues = [...t.cues, { ...first, kind: 'main', index: -1 }];
    }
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
    if (t.bpm && t.bpm > 0) {
      const firstBeat = t.firstBeatSec ?? t.beatgrid?.[0]?.startSec;
      db.setAnalysis(id, {
        bpm: t.bpm,
        ...(firstBeat != null ? { firstBeatFrame: secToFrames(firstBeat, sampleRate) } : {}),
        // The DJ prepared this grid in their own software: don't let re-analysis replace it.
        bpmLocked: 1,
      });
    }
    const rows = t.cues
      .map((c) => {
        const type = CUE_KIND_TO_CUE_TYPE[c.kind];
        if (type == null) return null; // memory cues: no slot in our model yet
        const position = secToFrames(c.startSec, sampleRate);
        const length = c.endSec != null && c.endSec > c.startSec ? secToFrames(c.endSec, sampleRate) - position : 0;
        return { type, position, length, hotcue: c.kind === 'hotcue' || c.kind === 'loop' ? c.index : -1, label: c.label ?? null, color: c.color ?? null };
      })
      .filter((r): r is NonNullable<typeof r> => r != null && (r.type !== 1 && r.type !== 4 ? true : r.hotcue >= 0));
    if (rows.length) {
      db.setCues(id, rows);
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

// ── Library files: import any supported format, export rekordbox / Traktor / M3U / CSV ──

/** Parse a library/playlist file by content + name. */
export function parseLibraryFile(name: string, bytes: Uint8Array, dir: string): InteropLibrary {
  const fmt = detectFormat(name, bytes.subarray(0, 4096));
  const text = () => new TextDecoder('utf-8').decode(bytes);
  switch (fmt) {
    case 'rekordbox-xml':
      return parseRekordboxXml(text());
    case 'traktor-nml':
      return parseTraktorNml(text());
    case 'itunes-xml':
      return parseItunesXml(text());
    case 'm3u':
      return parseM3u(text(), { baseDir: dir, name: name.replace(/\.[^.]+$/, '') });
    case 'csv':
      return parseCsv(text(), { name: name.replace(/\.[^.]+$/, '') });
    case 'serato-crate':
      return { tracks: [], playlists: [seratoCrateToPlaylist(name, bytes, '/')] };
    case 'serato-database':
      return { tracks: parseSeratoDatabase(bytes, '/'), playlists: [] };
    case 'mochamix-library':
      return parseOpenLibrary(text());
    default:
      throw new Error(`Unrecognized library file: ${name}`);
  }
}

const CUE_TYPE_TO_KIND: Record<number, InteropCue['kind']> = { 1: 'hotcue', 2: 'main', 4: 'loop', 6: 'intro', 7: 'outro' };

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
    const cues: InteropCue[] = db.getCues(r.id).flatMap((c) => {
      const kind = CUE_TYPE_TO_KIND[c.type];
      if (!kind) return [];
      const startSec = c.position / sampleRate;
      return [
        {
          kind,
          index: kind === 'hotcue' || kind === 'loop' ? c.hotcue : -1,
          startSec,
          ...(c.length > 0 ? { endSec: (c.position + c.length) / sampleRate } : {}),
          ...(c.label ? { label: c.label } : {}),
          ...(c.color != null ? { color: c.color } : {}),
        },
      ];
    });
    tracks.push({
      location: r.location,
      ...(r.title ? { title: r.title } : {}),
      ...(r.artist ? { artist: r.artist } : {}),
      ...(r.album ? { album: r.album } : {}),
      ...(r.genre ? { genre: r.genre } : {}),
      ...(r.comment ? { comment: r.comment } : {}),
      ...(r.year && Number(r.year) ? { year: Number(r.year) } : {}),
      ...(r.rating ? { rating: r.rating } : {}),
      ...(r.bpm > 0 ? { bpm: r.bpm } : {}),
      ...(r.key ? { key: r.key } : {}),
      ...(r.duration ? { durationSec: r.duration } : {}),
      ...(r.color != null ? { color: r.color } : {}),
      ...(r.bpm > 0 && r.firstBeatFrame >= 0 ? { firstBeatSec: r.firstBeatFrame / sampleRate } : {}),
      ...(r.timesPlayed ? { playCount: r.timesPlayed } : {}),
      cues,
    });
  }
  const playlists: InteropLibrary['playlists'] = [];
  if (scope.playlistId != null || scope.crateId != null) {
    playlists.push({ name: 'MochaMix export', path: [], trackLocations: rows.map((r) => r.location), kind: 'playlist' });
  } else {
    for (const p of db.listPlaylists()) {
      playlists.push({ name: p.name, path: [], trackLocations: db.playlistTracks(p.id).map((t) => t.location), kind: 'playlist' });
    }
    for (const c of db.listCrates()) {
      playlists.push({ name: c.name, path: [], trackLocations: db.crateTracks(c.id).map((t) => t.location), kind: 'crate' });
    }
  }
  return { tracks, playlists };
}

export type ExportFormat = 'rekordbox-xml' | 'traktor-nml' | 'm3u' | 'csv' | 'mochamix-json';

export function writeLibraryFile(lib: InteropLibrary, format: ExportFormat): string {
  switch (format) {
    case 'mochamix-json':
      return writeOpenLibrary(lib);
    case 'rekordbox-xml':
      return writeRekordboxXml(lib);
    case 'traktor-nml':
      return writeTraktorNml(lib);
    case 'm3u':
      return writeM3u(lib.playlists[0] ?? { name: 'MochaMix', path: [], trackLocations: lib.tracks.map((t) => t.location), kind: 'playlist' }, lib.tracks);
    case 'csv':
      return writeCsv(lib.playlists[0] ?? { name: 'MochaMix', path: [], trackLocations: lib.tracks.map((t) => t.location), kind: 'playlist' }, lib.tracks);
  }
}
