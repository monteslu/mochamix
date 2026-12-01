/**
 * M3U / M3U8 playlists. Parses plain and extended (#EXTM3U + #EXTINF) lists;
 * entries may be absolute paths, file:// URLs, or paths relative to the
 * playlist's directory (resolved when `baseDir` is given). Other URLs (http)
 * are skipped. Writes extended M3U by default.
 */

import type { InteropLibrary, InteropPlaylist, InteropTrack } from './model.js';
import { fmtNum } from './model.js';
import { fileUrlToPath, isWindowsPath, normalizePath } from './paths.js';

export interface M3uParseOptions {
  /** Playlist name (usually the file name without extension). */
  name?: string;
  /** Directory of the playlist file, used to resolve relative entries. */
  baseDir?: string;
  path?: string[];
}

function resolve(entry: string, baseDir: string | undefined): string {
  const winBase = baseDir !== undefined && (isWindowsPath(baseDir) || baseDir.startsWith('\\\\'));
  const e = winBase ? entry.replace(/\\/g, '/') : normalizePath(entry);
  if (/^file:/i.test(e)) return fileUrlToPath(e);
  if (e.startsWith('/') || isWindowsPath(e) || !baseDir) return e;
  const base = normalizePath(baseDir).replace(/\/+$/, '');
  const segs = `${base}/${e}`.split('/');
  const out: string[] = [];
  for (const s of segs) {
    if (s === '.') continue;
    if (s === '..' && out.length > 1) out.pop();
    else out.push(s);
  }
  return out.join('/');
}

export function parseM3u(text: string, opts: M3uParseOptions = {}): InteropLibrary {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n|\r/);
  const tracks = new Map<string, InteropTrack>();
  const trackLocations: string[] = [];
  let pending: { durationSec?: number; artist?: string; title?: string } | undefined;
  let name = opts.name;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const inf = /^#EXTINF:\s*(-?[\d.]+)?[^,]*,(.*)$/i.exec(line);
      if (inf) {
        pending = {};
        const d = inf[1] !== undefined ? Number(inf[1]) : NaN;
        if (Number.isFinite(d) && d > 0) pending.durationSec = d;
        const disp = inf[2]!.trim();
        const sep = disp.indexOf(' - ');
        if (sep >= 0) {
          if (disp.slice(0, sep).trim()) pending.artist = disp.slice(0, sep).trim();
          if (disp.slice(sep + 3).trim()) pending.title = disp.slice(sep + 3).trim();
        } else if (disp) pending.title = disp;
      } else if (/^#PLAYLIST:/i.test(line) && name === undefined) {
        name = line.slice(10).trim();
      }
      continue;
    }
    if (/^[a-z][a-z0-9+.-]+:\/\//i.test(line) && !/^file:/i.test(line)) {
      pending = undefined;
      continue;
    }
    const loc = resolve(line, opts.baseDir);
    trackLocations.push(loc);
    let t = tracks.get(loc);
    if (!t) {
      t = { location: loc, cues: [] };
      tracks.set(loc, t);
    }
    if (pending) {
      if (pending.durationSec !== undefined) t.durationSec = pending.durationSec;
      if (pending.artist !== undefined) t.artist = pending.artist;
      if (pending.title !== undefined) t.title = pending.title;
    }
    pending = undefined;
  }
  const playlist: InteropPlaylist = {
    name: name ?? 'Playlist',
    path: opts.path ?? [],
    trackLocations,
    kind: 'playlist',
  };
  return { tracks: [...tracks.values()], playlists: [playlist] };
}

export interface M3uWriteOptions {
  /** Write #EXTM3U/#EXTINF lines. Default true. */
  extended?: boolean;
  /** Write paths relative to this directory when they are inside it. */
  relativeTo?: string;
  /** Line ending. Default "\n". */
  eol?: string;
}

export function writeM3u(
  playlist: InteropPlaylist,
  tracks: InteropTrack[] = [],
  opts: M3uWriteOptions = {},
): string {
  const extended = opts.extended ?? true;
  const eol = opts.eol ?? '\n';
  const byLoc = new Map(tracks.map((t) => [t.location, t]));
  const base = opts.relativeTo
    ? `${normalizePath(opts.relativeTo).replace(/\/+$/, '')}/`
    : undefined;
  const lines: string[] = [];
  if (extended) {
    lines.push('#EXTM3U');
    lines.push(`#PLAYLIST:${playlist.name}`);
  }
  for (const loc of playlist.trackLocations) {
    if (extended) {
      const t = byLoc.get(loc);
      const dur = t?.durationSec !== undefined ? fmtNum(t.durationSec, 0) : '-1';
      const disp =
        t?.artist && t.title ? `${t.artist} - ${t.title}` : (t?.title ?? t?.artist ?? '');
      lines.push(`#EXTINF:${dur},${disp.replace(/[\r\n]+/g, ' ')}`);
    }
    const n = normalizePath(loc);
    lines.push(base && n.startsWith(base) ? n.slice(base.length) : n);
  }
  return lines.join(eol) + eol;
}
