/**
 * MochaMix Open Library: a plain, versioned JSON interchange file for a DJ library (tracks,
 * tempo maps, cues with colors/names, saved loops, playlists and crates). It is the neutral
 * model of this package written out as-is, so anything readable here round-trips through it.
 * Spec: packages/interop/SPEC.md.
 */

import type { InteropLibrary, InteropTrack, InteropPlaylist, InteropCueKind } from './model.js';

export const OPEN_LIBRARY_FORMAT = 'mochamix-library';
export const OPEN_LIBRARY_VERSION = 1;

export interface OpenLibraryFile extends InteropLibrary {
  format: typeof OPEN_LIBRARY_FORMAT;
  version: number;
  /** Producing app, free text (e.g. "MochaMix 0.3.0"). */
  generator?: string;
  /** ISO-8601 creation time. */
  created?: string;
}

const CUE_KINDS: readonly InteropCueKind[] = ['main', 'hotcue', 'memory', 'loop', 'intro', 'outro'];

export function writeOpenLibrary(lib: InteropLibrary, generator = 'MochaMix'): string {
  const file: OpenLibraryFile = {
    format: OPEN_LIBRARY_FORMAT,
    version: OPEN_LIBRARY_VERSION,
    generator,
    created: new Date().toISOString(),
    tracks: lib.tracks,
    playlists: lib.playlists,
  };
  return JSON.stringify(file, null, 1);
}

export class OpenLibraryError extends Error {}

/** Parse + validate. Unknown fields are ignored (forward compatible within a major version). */
export function parseOpenLibrary(text: string): InteropLibrary {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new OpenLibraryError(`not JSON: ${String(e)}`);
  }
  const f = raw as Partial<OpenLibraryFile>;
  if (f?.format !== OPEN_LIBRARY_FORMAT) throw new OpenLibraryError('not a mochamix-library file');
  if (typeof f.version !== 'number' || f.version > OPEN_LIBRARY_VERSION) {
    throw new OpenLibraryError(`unsupported version ${String(f.version)} (this reader handles ${OPEN_LIBRARY_VERSION})`);
  }
  const tracks: InteropTrack[] = (Array.isArray(f.tracks) ? f.tracks : []).filter(
    (t): t is InteropTrack => !!t && typeof t.location === 'string' && t.location.length > 0,
  );
  for (const t of tracks) {
    t.cues = (Array.isArray(t.cues) ? t.cues : []).filter(
      (c) => c && CUE_KINDS.includes(c.kind) && typeof c.startSec === 'number' && Number.isFinite(c.startSec) && typeof c.index === 'number',
    );
  }
  const playlists: InteropPlaylist[] = (Array.isArray(f.playlists) ? f.playlists : []).filter(
    (p): p is InteropPlaylist => !!p && typeof p.name === 'string' && Array.isArray(p.trackLocations),
  );
  for (const p of playlists) {
    p.path = Array.isArray(p.path) ? p.path.filter((x) => typeof x === 'string') : [];
    p.kind = p.kind === 'crate' ? 'crate' : 'playlist';
  }
  return { tracks, playlists };
}
