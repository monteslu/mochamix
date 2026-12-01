/**
 * Serato crates: `_Serato_/Subcrates/<name>.crate`. A crate file is a stream
 * of tag(4) + u32 BE length + payload fields: "vrsn" (UTF-16BE version
 * string), optional "osrt"/"ovct" column metadata, and one "otrk" per track
 * containing a "ptrk" UTF-16BE path. Paths are relative to the root of the
 * volume holding the `_Serato_` folder ("Users/me/Music/a.mp3").
 * Nested crates are encoded in the file name with "%%" between levels.
 */

import type { InteropPlaylist } from '../model.js';
import { normalizePath } from '../paths.js';
import {
  concatBytes,
  decodeUtf16be,
  field,
  readFields,
  textField,
  type SeratoField,
} from './binary.js';

export const SERATO_CRATE_VERSION = '1.0/Serato ScratchLive Crate';

export interface SeratoCrate {
  version: string;
  /** Column names from "ovct"/"tvcn", in order. */
  columns: string[];
  /** Sort column from "osrt"/"tvcn", if present. */
  sortColumn?: string;
  /** Track paths relative to the volume root, as stored. */
  trackPaths: string[];
}

export function parseSeratoCrate(bytes: Uint8Array): SeratoCrate {
  const crate: SeratoCrate = { version: '', columns: [], trackPaths: [] };
  const sub = (f: SeratoField, tag: string) => readFields(f.data).find((x) => x.tag === tag);
  for (const f of readFields(bytes)) {
    switch (f.tag) {
      case 'vrsn':
        crate.version = decodeUtf16be(f.data);
        break;
      case 'otrk': {
        const p = sub(f, 'ptrk');
        if (p) crate.trackPaths.push(decodeUtf16be(p.data));
        break;
      }
      case 'ovct': {
        const c = sub(f, 'tvcn');
        if (c) crate.columns.push(decodeUtf16be(c.data));
        break;
      }
      case 'osrt': {
        const c = sub(f, 'tvcn');
        if (c) crate.sortColumn = decodeUtf16be(c.data);
        break;
      }
    }
  }
  return crate;
}

export const DEFAULT_SERATO_COLUMNS = [
  'song',
  'artist',
  'bpm',
  'key',
  'album',
  'length',
  'comment',
];

export function writeSeratoCrate(
  crate: Partial<SeratoCrate> & { trackPaths: string[] },
): Uint8Array {
  const parts: Uint8Array[] = [textField('vrsn', crate.version || SERATO_CRATE_VERSION)];
  const sortColumn = crate.sortColumn ?? 'song';
  parts.push(
    field('osrt', concatBytes([textField('tvcn', sortColumn), field('brev', new Uint8Array([0]))])),
  );
  for (const col of crate.columns?.length ? crate.columns : DEFAULT_SERATO_COLUMNS) {
    parts.push(field('ovct', concatBytes([textField('tvcn', col), textField('tvcw', '0')])));
  }
  for (const p of crate.trackPaths) parts.push(field('otrk', textField('ptrk', p)));
  return concatBytes(parts);
}

// ---------------------------------------------------------------------------
// Paths and names

/** Join a crate-relative path with the volume root ("/", "C:/", "/Volumes/USB"). */
export function seratoPathToAbsolute(rel: string, volumeRoot = '/'): string {
  const root = normalizePath(volumeRoot).replace(/\/+$/, '');
  const r = normalizePath(rel).replace(/^\/+/, '');
  return `${root}/${r}`;
}

/** Strip the volume root from an absolute path (Serato stores no leading slash). */
export function absoluteToSeratoPath(abs: string, volumeRoot = '/'): string {
  const a = normalizePath(abs);
  const root = normalizePath(volumeRoot).replace(/\/+$/, '');
  if (root && (a.startsWith(`${root}/`) || a.toLowerCase().startsWith(`${root.toLowerCase()}/`))) {
    return a.slice(root.length + 1);
  }
  return a.replace(/^[A-Za-z]:/, '').replace(/^\/+/, '');
}

/** "Parent%%Child.crate" to {name:"Child", path:["Parent"]}. */
export function crateNameFromFilename(filename: string): { name: string; path: string[] } {
  const base = filename.replace(/^.*[\\/]/, '').replace(/\.crate$/i, '');
  const parts = base.split('%%');
  const name = parts.pop() ?? '';
  return { name, path: parts };
}

export function crateFilename(name: string, path: string[] = []): string {
  return `${[...path, name].join('%%')}.crate`;
}

export function seratoCrateToPlaylist(
  filename: string,
  bytes: Uint8Array,
  volumeRoot = '/',
): InteropPlaylist {
  const { name, path } = crateNameFromFilename(filename);
  const crate = parseSeratoCrate(bytes);
  return {
    name,
    path,
    trackLocations: crate.trackPaths.map((p) => seratoPathToAbsolute(p, volumeRoot)),
    kind: 'crate',
  };
}

export function playlistToSeratoCrate(
  playlist: InteropPlaylist,
  volumeRoot = '/',
): { filename: string; bytes: Uint8Array } {
  return {
    filename: crateFilename(playlist.name, playlist.path),
    bytes: writeSeratoCrate({
      trackPaths: playlist.trackLocations.map((l) => absoluteToSeratoPath(l, volumeRoot)),
    }),
  };
}
