import { execFile } from 'node:child_process';
import { join, relative, isAbsolute, sep } from 'node:path';
import { readFile, realpath, readdir, cp, lstat } from 'node:fs/promises';
import {
  parseAnlz,
  anlzBeatsToTempoMarkers,
  type InteropLibrary,
  type InteropTrack,
} from '@dj/interop';

export async function inside(root: string, path: string) {
  const file = await realpath(path),
    r = relative(await realpath(root), file);
  if (!r || r === '..' || r.startsWith('..' + sep) || isAbsolute(r))
    throw Error('Path outside drive');
  return file;
}
export function player(args: string[], input?: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = execFile(
      process.env.MOCHAMIX_RBX_CLI || 'rbx-cli',
      ['usb', ...args, '--json'],
      { maxBuffer: 128 * 1024 * 1024 },
      (err, out, stderr) => {
        if (err)
          reject(
            Error((stderr || out || err.message).slice(-600) + ' (requires rbx-cli 1.13 on PATH)'),
          );
        else resolve(out);
      },
    );
    p.stdin?.on('error', () => {});
    p.stdin?.end(JSON.stringify(input));
  });
}
type Entry = Pick<
  InteropTrack,
  'title' | 'artist' | 'album' | 'genre' | 'durationSec' | 'bpm' | 'key' | 'rating' | 'comment'
> & {
  id: number;
  path: string;
  analysisPath?: string;
  cues?: { timeMs: number; slot?: string; loopEndMs?: number; comment?: string }[];
};
export async function readPlayer(root: string): Promise<InteropLibrary> {
  const data = (await player(['inspect', root, '--cues']))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .find((x) => x.type === 'result')?.data as {
    tracks: Entry[];
    playlists: {
      id: number;
      name: string;
      parentId: number;
      folder: boolean;
      trackIds: number[];
    }[];
  };
  const paths = new Map<number, string>(),
    tracks: InteropTrack[] = [];
  for (const { id, path, analysisPath, cues, ...meta } of data.tracks) {
    const location = await inside(root, join(root, path));
    paths.set(id, location);
    const t: InteropTrack = {
      location,
      title: meta.title,
      artist: meta.artist,
      genre: meta.genre,
      album: meta.album,
      durationSec: meta.durationSec,
      bpm: meta.bpm,
      key: meta.key,
      rating: meta.rating,
      comment: meta.comment,
      cues: (cues || []).map((c) => ({
        kind: c.loopEndMs ? 'loop' : c.slot ? 'hotcue' : 'memory',
        index: c.slot ? c.slot.charCodeAt(0) - 65 : -1,
        startSec: c.timeMs / 1000,
        endSec: c.loopEndMs ? c.loopEndMs / 1000 : undefined,
        label: c.comment,
      })),
    };
    if (analysisPath)
      try {
        t.beatgrid = anlzBeatsToTempoMarkers(
          parseAnlz(await readFile(await inside(root, join(root, analysisPath)))).beats ?? [],
        );
      } catch {
        console.warn('No readable beat grid for', location);
      }
    tracks.push(t);
  }
  return {
    tracks,
    playlists: data.playlists
      .filter((p) => !p.folder)
      .map((p) => {
        const path: string[] = [],
          seen = new Set<number>();
        let id = p.parentId;
        while (id && !seen.has(id)) {
          seen.add(id);
          const folder = data.playlists.find((f) => f.id === id);
          if (!folder) break;
          path.unshift(folder.name);
          id = folder.parentId;
        }
        return {
          name: p.name,
          path,
          kind: 'playlist',
          trackLocations: p.trackIds.flatMap((id) => paths.get(id) ?? []),
        };
      }),
  };
}
export async function fresh(root: string) {
  if ((await readdir(root)).length)
    throw Error('Choose an empty destination. Existing files are protected.');
}
export async function backup(src: string, dest: string) {
  await fresh(dest);
  const rel = relative(await realpath(src), await realpath(dest));
  if (!rel || (!isAbsolute(rel) && rel.split(sep)[0] !== '..'))
    throw Error('Choose a separate destination');
  await lstat(join(src, 'PIONEER'));
  for (const name of ['PIONEER', 'Contents'])
    if ((await readdir(src)).includes(name))
      await cp(join(src, name), join(dest, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: async (f) => {
          const s = await lstat(f);
          return s.isDirectory() || s.isFile();
        },
      });
}
export async function writePlayer(root: string, rows: InteropTrack[]) {
  await fresh(root);
  if (!rows.length) throw Error('No tracks selected');
  const tracks = rows.map((t, i) => ({
    ref: String(i + 1),
    path: t.location,
    title: t.title,
    artist: t.artist,
    album: t.album,
    key: t.key,
    genre: t.genre,
    bpm: t.bpm,
    beatGrid: t.beatgrid?.length
      ? { anchors: t.beatgrid.map((m) => ({ timeMs: Math.round(m.startSec * 1000), bpm: m.bpm })) }
      : t.bpm
        ? { anchors: [{ timeMs: Math.round((t.firstBeatSec || 0) * 1000), bpm: t.bpm }] }
        : undefined,
    cues: t.cues.map((c) => {
      const hot = c.index >= 0 && c.index < 16;
      return {
        type: hot ? 'hot' : 'memory',
        slot: hot ? String.fromCharCode(65 + c.index) : undefined,
        timeMs: Math.round(c.startSec * 1000),
        loopEndMs: c.kind === 'loop' && c.endSec ? Math.round(c.endSec * 1000) : undefined,
        comment: c.label,
      };
    }),
  }));
  await player(['export', '--to', root], {
    tracks,
    playlists: [{ name: 'MochaMix', tracks: tracks.map((t) => t.ref) }],
    options: { prune: false },
  });
  await player(['verify', root]);
}
