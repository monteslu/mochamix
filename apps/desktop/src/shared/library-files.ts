import { MAX_HOTCUES } from '@dj/control-bus';
import type { LibTrack, StoredCue } from './ipc.js';
import {
  parseVirtualDj,
  parseSeratoDatabase,
  seratoCrateToPlaylist,
  CUE_KIND_TO_CUE_TYPE,
  secToFrames,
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
export function withCrateTracks(lib: InteropLibrary) {
  const seen = new Set(lib.tracks.map((t) => t.location));
  for (const list of lib.playlists)
    for (const location of list.trackLocations) {
      if (!seen.has(location)) {
        seen.add(location);
        lib.tracks.push({ location, cues: [] });
      }
    }
  return lib;
}

// Preserve numbered pads first. Use the earliest memory cue as the load cue,
// then place other memory cues, unslotted loops and collisions in spare pads.
function assignPads(cues: InteropCue[]) {
  const main = cues.some((c) => c.kind === 'main')
    ? undefined
    : cues.filter((c) => c.kind === 'memory').sort((a, b) => a.startSec - b.startSec)[0];
  const used = new Set<number>();
  const deferred: InteropCue[] = [];
  const result: InteropCue[] = [];
  for (const c of cues) {
    if (c === main) {
      result.push({ ...c, kind: 'main', index: -1 });
      continue;
    }
    if (c.kind === 'hotcue' || c.kind === 'loop' || c.kind === 'memory') {
      if (
        c.kind === 'memory' ||
        !Number.isInteger(c.index) ||
        c.index < 0 ||
        c.index >= MAX_HOTCUES ||
        used.has(c.index)
      ) {
        deferred.push(c);
        continue;
      }
      used.add(c.index);
    }
    result.push(c);
  }
  let index = 0;
  for (const c of deferred) {
    while (used.has(index)) index++;
    if (index >= MAX_HOTCUES) break;
    result.push({ ...c, kind: c.kind === 'loop' ? 'loop' : 'hotcue', index: index++ });
  }
  return result;
}

export function storedCues(t: InteropTrack, sampleRate: number) {
  return assignPads(t.cues)
    .map((c) => {
      const type = CUE_KIND_TO_CUE_TYPE[c.kind];
      if (type == null) return null; // memory cues: no slot in our model yet
      const position = secToFrames(c.startSec, sampleRate);
      const length =
        c.endSec != null && c.endSec > c.startSec
          ? secToFrames(c.endSec, sampleRate) - position
          : 0;
      return {
        type,
        position,
        length,
        hotcue: c.kind === 'hotcue' || c.kind === 'loop' ? c.index : -1,
        label: c.label ?? null,
        color: c.color ?? null,
      };
    })
    .filter(
      (r): r is NonNullable<typeof r> =>
        r != null && (r.type !== 1 && r.type !== 4 ? true : r.hotcue >= 0),
    );
}
// ── Library files: import any supported format, export rekordbox / Traktor / M3U / CSV ──

/** Parse a library/playlist file by content + name. */
export function parseLibraryFile(name: string, bytes: Uint8Array, dir: string): InteropLibrary {
  const fmt = detectFormat(name, bytes.subarray(0, 4096));
  const root = dir.replace(/\\/g, '/').match(/^(.*)\/_Serato_(?:\/Subcrates)?$/i)?.[1];
  const volume = root && !/\/Music$/i.test(root) ? root : dir.match(/^[a-z]:[\\/]/i)?.[0] || '/';
  const text = () =>
    new TextDecoder(
      bytes[0] === 255 && bytes[1] === 254
        ? 'utf-16le'
        : bytes[0] === 254 && bytes[1] === 255
          ? 'utf-16be'
          : 'utf-8',
    ).decode(bytes);
  switch (fmt) {
    case 'virtualdj-xml':
      return parseVirtualDj(text());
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
      return withCrateTracks({
        tracks: [],
        playlists: [seratoCrateToPlaylist(name, bytes, volume)],
      });
    case 'serato-database':
      return { tracks: parseSeratoDatabase(bytes, volume), playlists: [] };
    case 'mochamix-library':
      return parseOpenLibrary(text());
    default:
      throw new Error(`Unrecognized library file: ${name}`);
  }
}

const CUE_TYPE_TO_KIND: Record<number, InteropCue['kind']> = {
  1: 'hotcue',
  2: 'main',
  4: 'loop',
  6: 'intro',
  7: 'outro',
};

export function exportTrack(r: LibTrack, stored: StoredCue[], sampleRate: number): InteropTrack {
  const cues: InteropCue[] = stored.flatMap((c) => {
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
  return {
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
  };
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
      return writeM3u(
        lib.playlists[0] ?? {
          name: 'MochaMix',
          path: [],
          trackLocations: lib.tracks.map((t) => t.location),
          kind: 'playlist',
        },
        lib.tracks,
      );
    case 'csv':
      return writeCsv(
        lib.playlists[0] ?? {
          name: 'MochaMix',
          path: [],
          trackLocations: lib.tracks.map((t) => t.location),
          kind: 'playlist',
        },
        lib.tracks,
      );
  }
}

export function unnest(name:string){
 const path=name.split(' / ')
 return {name:path.pop()!,path}
}
export function issues(lib:InteropLibrary,rate:number,existing:(location:string)=>{cues:boolean,grid:boolean}|undefined){
 const rows:string[]=[]
 const locations=new Set(lib.tracks.map(t=>t.location))
 for(const t of lib.tracks){
 const old=existing(t.location),details=[]
 if(old?.cues&&t.cues.length)details.push('keep local cues')
 if(old?.grid&&t.beatgrid?.length)details.push('keep local grid')
 const count=storedCues(t,rate).length
 if(count<t.cues.length)details.push((t.cues.length-count)+' markers outside playable slots')
 if(t.cues.some(c=>c.kind==='memory'||(c.kind==='loop'&&c.index<0)))details.push('memory markers mapped to load cue or spare pads')
 if(details.length)rows.push((t.title||t.location)+' · '+details.join(', '))
 }
 for(const p of lib.playlists){
 const count=p.trackLocations.filter(l=>!locations.has(l)).length
 if(count)rows.push(p.name+' · '+count+' missing entries')
 }
 return rows
}
