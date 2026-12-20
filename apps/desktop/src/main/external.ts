import { dialog } from 'electron';
import { stat, readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { type InteropLibrary, rhythmDb } from '@dj/interop';
import { readSqliteLibrary } from './sqlite-library.js';
import { parseLibraryFile, importInterop } from './drive-library.js';
import type { LibraryDb } from '@dj/db';

let file = '',
  mtime = -1;
let lib: InteropLibrary = { tracks: [], playlists: [] };
export function detach() {
  file = '';
  mtime = -1;
  lib = { tracks: [], playlists: [] };
}
export async function external(pick = false) {
  let path = file;
  if (pick) {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        {
          name: 'External library',
          extensions: ['xml', 'db', 'sqlite', 'sqlite3', 'nml', 'm3u', 'm3u8', 'crate'],
        },
      ],
    });
    if (result.canceled) return '';
    path = result.filePaths[0]!;
  }
  if (!path) return '';
  const stamp = (await stat(path)).mtimeMs;
  if (!pick && mtime === stamp) return '';
  const parsed = /\.(db|sqlite3?)$/i.test(path)
    ? await readSqliteLibrary(path)
    : /^rhythmdb\.xml$/i.test(basename(path))
      ? rhythmDb(await readFile(path, 'utf8'))
      : parseLibraryFile(basename(path), await readFile(path), dirname(path));
  if (!pick && file !== path) return '';
  file = path;
  mtime = stamp;
  lib = parsed;
  return JSON.stringify({
    name: basename(path),
    tracks: lib.tracks.map((t) =>
      [t.artist, t.title || basename(t.location)].filter(Boolean).join(' · '),
    ),
    playlists: lib.playlists.map((p) => [...p.path, p.name].join(' / ')),
  });
}
export function adopt(db: LibraryDb, indices: number[], rate: number) {
  const subset = indices.length
    ? { tracks: indices.map((i) => lib.tracks[i]!), playlists: [] }
    : lib;
  const summary = importInterop(db, subset, rate, basename(file));
  return 'Imported ' + summary.tracks + ' tracks and ' + summary.playlists + ' lists';
}
