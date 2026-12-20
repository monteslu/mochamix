import { parseXml, child, childrenNamed } from './xml.js';
import { normalizePath } from './paths.js';
import type { InteropLibrary, InteropTrack } from './model.js';

// Scan stores seconds per beat. Some POIs carry BPM directly.
function tempo(raw?: string) {
  const x = Number(raw);
  return Number.isFinite(x) && x > 0 ? (x < 4 ? 60 / x : x) : undefined;
}
export function parseVirtualDj(xml: string): InteropLibrary {
  const root = parseXml(xml);
  if (root.name !== 'VirtualDJ_Database') throw new Error('Expected a VirtualDJ database');
  const tracks: InteropTrack[] = [];
  for (const song of childrenNamed(root, 'Song')) {
    const path = song.attrs.FilePath;
    if (!path || /^\w+:\/\//.test(path) || path.startsWith('netsearch:')) continue;
    const tags = child(song, 'Tags')?.attrs ?? {};
    const scan = child(song, 'Scan')?.attrs ?? {};
    const t: InteropTrack = { location: normalizePath(path), cues: [] };
    if (tags.Title) t.title = tags.Title;
    if (tags.Author) t.artist = tags.Author;
    if (tags.Genre) t.genre = tags.Genre;
    if (tags.Album) t.album = tags.Album;
    if (tags.Key || scan.Key) t.key = (tags.Key || scan.Key)!;
    const length = Number(child(song, 'Infos')?.attrs.SongLength);
    if (length > 0) t.durationSec = length;
    const pois = childrenNamed(song, 'Poi').map((p) => p.attrs);
    const grid = pois.find((p) => p.Type === 'beatgrid');
    const bpm = tempo(grid?.Bpm) ?? tempo(scan.Bpm) ?? tempo(tags.Bpm);
    if (bpm) t.bpm = bpm;
    if (grid && Number.isFinite(Number(grid.Pos))) t.firstBeatSec = Number(grid.Pos);
    for (const p of pois) {
      const startSec = Number(p.Pos);
      const loop = p.Type === 'loop';
      if ((!loop && p.Type !== 'cue') || !Number.isFinite(startSec) || startSec < 0) continue;
      const num = Number(p.Num || p.Slot);
      const index = Number.isInteger(num) && num > 0 ? num - 1 : -1;
      const size = Number(p.Size);
      if (loop && (!bpm || !(size > 0) || !Number.isFinite(size))) continue;
      t.cues.push({
        kind: loop ? 'loop' : index < 0 ? 'memory' : 'hotcue',
        index,
        startSec,
        ...(loop && bpm ? { endSec: startSec + (size * 60) / bpm } : {}),
        ...(p.Name ? { label: p.Name } : {}),
        ...(p.Color && Number.isFinite(Number(p.Color))
          ? { color: Number(p.Color) & 0xffffff }
          : {}),
      });
    }
    tracks.push(t);
  }
  return { tracks, playlists: [] };
}
