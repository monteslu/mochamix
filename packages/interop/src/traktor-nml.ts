/**
 * Traktor NML (collection.nml and exported playlist .nml files).
 *
 * ENTRY (TITLE, ARTIST) with children LOCATION (VOLUME, DIR using "/:" as the
 * separator, FILE), ALBUM (TITLE), INFO (GENRE, COMMENT, KEY, PLAYCOUNT,
 * PLAYTIME/PLAYTIME_FLOAT s, RANKING 0..255, BITRATE bps, IMPORT_DATE and
 * RELEASE_DATE "yyyy/m/d"), TEMPO (BPM), MUSICAL_KEY (VALUE 0..23) and CUE_V2
 * (TYPE 0 cue / 1 fade-in / 2 fade-out / 3 load / 4 grid / 5 loop, START and
 * LEN in ms, HOTCUE -1 or 0..7, NAME, optional COLOR "#RRGGBB").
 * PLAYLISTS: NODE tree (TYPE FOLDER / PLAYLIST, root "$ROOT"), entries are
 * PRIMARYKEY TYPE="TRACK" KEY = VOLUME + DIR + FILE.
 *
 * Volume mapping: a drive-letter VOLUME ("C:") yields "C:/..."; the boot
 * volume (option, default "Macintosh HD") yields "/..."; any other volume
 * yields "/Volumes/<name>/...". The writer applies the inverse.
 */

import type {
  InteropCue,
  InteropLibrary,
  InteropPlaylist,
  InteropTempoMarker,
  InteropTrack,
} from './model.js';
import {
  byteToStars,
  fmtNum,
  hex6,
  nonEmpty,
  parseHexColor,
  parseNum,
  starsToByte,
} from './model.js';
import { keyToTraktorValue, traktorValueToKey } from './keys.js';
import { normalizePath } from './paths.js';
import { attrs, child, childrenNamed, escapeXml, parseXml, type XmlElement } from './xml.js';

export interface TraktorOptions {
  /** Volume name that maps to "/" on macOS/Linux paths. Default "Macintosh HD". */
  bootVolume?: string;
}

const DEFAULT_BOOT_VOLUME = 'Macintosh HD';

const CUE_TYPE_CUE = 0;
const CUE_TYPE_FADE_IN = 1;
const CUE_TYPE_FADE_OUT = 2;
const CUE_TYPE_LOAD = 3;
const CUE_TYPE_GRID = 4;
const CUE_TYPE_LOOP = 5;

export interface TraktorLocation {
  volume: string;
  dir: string;
  file: string;
}

export function traktorLocationToPath(loc: TraktorLocation, opts: TraktorOptions = {}): string {
  const boot = opts.bootVolume ?? DEFAULT_BOOT_VOLUME;
  const dir = loc.dir.replace(/\/:/g, '/') || '/';
  const rel = (dir.startsWith('/') ? dir : `/${dir}`) + loc.file;
  if (/^[A-Za-z]:$/.test(loc.volume)) return loc.volume + rel;
  if (!loc.volume || loc.volume === boot) return rel;
  return `/Volumes/${loc.volume}${rel}`;
}

export function pathToTraktorLocation(path: string, opts: TraktorOptions = {}): TraktorLocation {
  const boot = opts.bootVolume ?? DEFAULT_BOOT_VOLUME;
  const p = normalizePath(path);
  let volume: string;
  let rest: string;
  const drive = /^([A-Za-z]:)(\/.*)?$/.exec(p);
  const vols = /^\/Volumes\/([^/]+)(\/.*)?$/.exec(p);
  if (drive) {
    volume = drive[1]!;
    rest = drive[2] ?? '/';
  } else if (vols) {
    volume = vols[1]!;
    rest = vols[2] ?? '/';
  } else {
    volume = boot;
    rest = p.startsWith('/') ? p : `/${p}`;
  }
  const slash = rest.lastIndexOf('/');
  const dirPart = rest.slice(0, slash + 1);
  const file = rest.slice(slash + 1);
  const segs = dirPart.split('/').filter((s) => s !== '');
  const dir = segs.length ? `/:${segs.join('/:')}/:` : '/:';
  return { volume, dir, file };
}

export function traktorPrimaryKey(loc: TraktorLocation): string {
  return loc.volume + loc.dir + loc.file;
}

function traktorDateToIso(s: string | undefined): string | undefined {
  const m = s ? /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s.trim()) : null;
  if (!m) return nonEmpty(s);
  return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
}

function isoToTraktorDate(s: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? `${m[1]}/${Number(m[2])}/${Number(m[3])}` : s;
}

function parseCue(el: XmlElement, out: InteropCue[], grid: number[]): void {
  const a = el.attrs;
  const type = parseNum(a.TYPE) ?? CUE_TYPE_CUE;
  const startMs = parseNum(a.START);
  if (startMs === undefined) return;
  const startSec = startMs / 1000;
  if (type === CUE_TYPE_GRID) {
    grid.push(startSec);
    return;
  }
  const hot = parseNum(a.HOTCUE) ?? -1;
  const lenMs = parseNum(a.LEN) ?? 0;
  let cue: InteropCue;
  switch (type) {
    case CUE_TYPE_LOOP:
      cue = {
        kind: 'loop',
        index: hot >= 0 ? hot : -1,
        startSec,
        endSec: (startMs + lenMs) / 1000,
      };
      break;
    case CUE_TYPE_LOAD:
      cue = { kind: 'main', index: -1, startSec };
      break;
    case CUE_TYPE_FADE_IN:
      cue = { kind: 'intro', index: -1, startSec };
      if (lenMs > 0) cue.endSec = (startMs + lenMs) / 1000;
      break;
    case CUE_TYPE_FADE_OUT:
      cue = { kind: 'outro', index: -1, startSec };
      if (lenMs > 0) cue.endSec = (startMs + lenMs) / 1000;
      break;
    default:
      cue =
        hot >= 0
          ? { kind: 'hotcue', index: hot, startSec }
          : { kind: 'memory', index: -1, startSec };
  }
  const name = nonEmpty(a.NAME);
  if (name !== undefined && name !== 'n.n.') cue.label = name;
  const color = parseHexColor(a.COLOR);
  if (color !== undefined) cue.color = color;
  out.push(cue);
}

function parseEntry(
  el: XmlElement,
  opts: TraktorOptions,
): { track: InteropTrack; key: string } | undefined {
  const locEl = child(el, 'LOCATION');
  if (!locEl || locEl.attrs.FILE === undefined) return undefined;
  const loc: TraktorLocation = {
    volume: locEl.attrs.VOLUME ?? '',
    dir: locEl.attrs.DIR ?? '/:',
    file: locEl.attrs.FILE,
  };
  const t: InteropTrack = { location: traktorLocationToPath(loc, opts), cues: [] };
  const set = <K extends keyof InteropTrack>(k: K, v: InteropTrack[K] | undefined) => {
    if (v !== undefined) t[k] = v;
  };
  set('title', nonEmpty(el.attrs.TITLE));
  set('artist', nonEmpty(el.attrs.ARTIST));
  set('album', nonEmpty(child(el, 'ALBUM')?.attrs.TITLE));
  const info = child(el, 'INFO');
  if (info) {
    const a = info.attrs;
    set('genre', nonEmpty(a.GENRE));
    set('comment', nonEmpty(a.COMMENT));
    set('key', nonEmpty(a.KEY));
    set('playCount', parseNum(a.PLAYCOUNT));
    const ranking = parseNum(a.RANKING);
    if (ranking !== undefined) t.rating = byteToStars(ranking);
    set('durationSec', parseNum(a.PLAYTIME_FLOAT) ?? parseNum(a.PLAYTIME));
    const br = parseNum(a.BITRATE);
    if (br) t.bitrate = Math.round(br / 1000);
    set('dateAdded', traktorDateToIso(a.IMPORT_DATE));
    const year = a.RELEASE_DATE ? parseNum(a.RELEASE_DATE.split('/')[0]) : undefined;
    if (year) t.year = year;
  }
  if (t.key === undefined) {
    const mk = parseNum(child(el, 'MUSICAL_KEY')?.attrs.VALUE);
    if (mk !== undefined) set('key', traktorValueToKey(mk));
  }
  const bpm = parseNum(child(el, 'TEMPO')?.attrs.BPM);
  if (bpm) t.bpm = bpm;
  const grid: number[] = [];
  for (const c of childrenNamed(el, 'CUE_V2')) parseCue(c, t.cues, grid);
  if (grid.length) {
    grid.sort((x, y) => x - y);
    t.firstBeatSec = grid[0]!;
    if (t.bpm) t.beatgrid = grid.map((startSec): InteropTempoMarker => ({ startSec, bpm: t.bpm! }));
  }
  return { track: t, key: traktorPrimaryKey(loc) };
}

function walkNodes(
  node: XmlElement,
  path: string[],
  keyToLocation: Map<string, string>,
  opts: TraktorOptions,
  out: InteropPlaylist[],
): void {
  const sub = child(node, 'SUBNODES');
  if (!sub) return;
  for (const n of childrenNamed(sub, 'NODE')) {
    const name = n.attrs.NAME ?? '';
    if (n.attrs.TYPE === 'FOLDER') {
      walkNodes(n, [...path, name], keyToLocation, opts, out);
      continue;
    }
    if (n.attrs.TYPE !== 'PLAYLIST') continue;
    const pl = child(n, 'PLAYLIST');
    const trackLocations: string[] = [];
    for (const e of pl ? childrenNamed(pl, 'ENTRY') : []) {
      const pk = child(e, 'PRIMARYKEY');
      const key = pk?.attrs.KEY;
      if (!key || (pk.attrs.TYPE && pk.attrs.TYPE !== 'TRACK')) continue;
      let loc = keyToLocation.get(key);
      if (loc === undefined) {
        const i = key.indexOf('/:');
        const vol = i < 0 ? '' : key.slice(0, i);
        const rest = i < 0 ? key : key.slice(i);
        const slash = rest.lastIndexOf('/:');
        loc = traktorLocationToPath(
          { volume: vol, dir: rest.slice(0, slash + 2), file: rest.slice(slash + 2) },
          opts,
        );
      }
      trackLocations.push(loc);
    }
    out.push({ name, path, trackLocations, kind: 'playlist' });
  }
}

export function parseTraktorNml(xml: string, opts: TraktorOptions = {}): InteropLibrary {
  const root = parseXml(xml);
  if (root.name !== 'NML') throw new Error(`Not a Traktor NML file (root <${root.name}>)`);
  const tracks: InteropTrack[] = [];
  const keyToLocation = new Map<string, string>();
  const coll = child(root, 'COLLECTION');
  for (const e of coll ? childrenNamed(coll, 'ENTRY') : []) {
    const parsed = parseEntry(e, opts);
    if (!parsed) continue;
    tracks.push(parsed.track);
    keyToLocation.set(parsed.key, parsed.track.location);
  }
  const playlists: InteropPlaylist[] = [];
  const pls = child(root, 'PLAYLISTS');
  const rootNode = pls ? child(pls, 'NODE') : undefined;
  if (rootNode) walkNodes(rootNode, [], keyToLocation, opts, playlists);
  return { tracks, playlists };
}

// ---------------------------------------------------------------------------
// Writer

/** Deterministic 32-hex-char id (Traktor playlist UUID format) from a string. */
function hashUuid(s: string): string {
  let out = '';
  for (let seed = 0; seed < 4; seed++) {
    let h = 0x811c9dc5 ^ seed;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    out += (h >>> 0).toString(16).padStart(8, '0');
  }
  return out;
}

function cueXml(c: InteropCue, order: number): string {
  let type = CUE_TYPE_CUE;
  let hot = -1;
  let lenMs = 0;
  switch (c.kind) {
    case 'hotcue':
      hot = Math.max(0, c.index);
      break;
    case 'loop':
      type = CUE_TYPE_LOOP;
      hot = c.index >= 0 ? c.index : -1;
      break;
    case 'main':
      type = CUE_TYPE_LOAD;
      break;
    case 'intro':
      type = CUE_TYPE_FADE_IN;
      break;
    case 'outro':
      type = CUE_TYPE_FADE_OUT;
      break;
    case 'memory':
      break;
  }
  if (c.endSec !== undefined) lenMs = Math.max(0, (c.endSec - c.startSec) * 1000);
  return `<CUE_V2${attrs([
    ['NAME', c.label ?? 'n.n.'],
    ['DISPL_ORDER', order],
    ['TYPE', type],
    ['START', fmtNum(c.startSec * 1000, 6)],
    ['LEN', fmtNum(lenMs, 6)],
    ['REPEATS', -1],
    ['HOTCUE', hot],
    ['COLOR', c.color !== undefined ? `#${hex6(c.color)}` : undefined],
  ])}></CUE_V2>`;
}

interface Folder {
  name: string;
  children: Array<{ folder: Folder } | { playlist: InteropPlaylist }>;
}

export function writeTraktorNml(lib: InteropLibrary, opts: TraktorOptions = {}): string {
  const L: string[] = [];
  L.push('<?xml version="1.0" encoding="UTF-8" standalone="no" ?>');
  L.push('<NML VERSION="19"><HEAD COMPANY="www.native-instruments.com" PROGRAM="Traktor"></HEAD>');
  L.push('<MUSICFOLDERS></MUSICFOLDERS>');
  L.push(`<COLLECTION ENTRIES="${lib.tracks.length}">`);
  for (const t of lib.tracks) {
    const loc = pathToTraktorLocation(t.location, opts);
    L.push(
      `<ENTRY${attrs([
        ['TITLE', t.title],
        ['ARTIST', t.artist],
      ])}>`,
    );
    L.push(
      `<LOCATION${attrs([
        ['DIR', loc.dir],
        ['FILE', loc.file],
        ['VOLUME', loc.volume],
        ['VOLUMEID', loc.volume],
      ])}></LOCATION>`,
    );
    if (t.album !== undefined) L.push(`<ALBUM${attrs([['TITLE', t.album]])}></ALBUM>`);
    L.push(
      `<INFO${attrs([
        ['BITRATE', t.bitrate !== undefined ? t.bitrate * 1000 : undefined],
        ['GENRE', t.genre],
        ['COMMENT', t.comment],
        ['KEY', t.key],
        ['PLAYCOUNT', t.playCount],
        ['PLAYTIME', t.durationSec !== undefined ? Math.round(t.durationSec) : undefined],
        ['PLAYTIME_FLOAT', t.durationSec !== undefined ? fmtNum(t.durationSec, 6) : undefined],
        ['RANKING', t.rating !== undefined ? starsToByte(t.rating) : undefined],
        ['IMPORT_DATE', t.dateAdded !== undefined ? isoToTraktorDate(t.dateAdded) : undefined],
        ['RELEASE_DATE', t.year !== undefined ? `${t.year}/1/1` : undefined],
      ])}></INFO>`,
    );
    if (t.bpm !== undefined)
      L.push(`<TEMPO BPM="${fmtNum(t.bpm, 6)}" BPM_QUALITY="100.000000"></TEMPO>`);
    const mk = keyToTraktorValue(t.key);
    if (mk !== undefined) L.push(`<MUSICAL_KEY VALUE="${mk}"></MUSICAL_KEY>`);
    let order = 0;
    const gridStarts = t.beatgrid?.length
      ? t.beatgrid.map((g) => g.startSec)
      : t.firstBeatSec !== undefined
        ? [t.firstBeatSec]
        : [];
    for (const g of gridStarts) {
      L.push(
        `<CUE_V2${attrs([
          ['NAME', 'AutoGrid'],
          ['DISPL_ORDER', order++],
          ['TYPE', CUE_TYPE_GRID],
          ['START', fmtNum(g * 1000, 6)],
          ['LEN', 0],
          ['REPEATS', -1],
          ['HOTCUE', -1],
        ])}></CUE_V2>`,
      );
    }
    for (const c of t.cues) L.push(cueXml(c, order++));
    L.push('</ENTRY>');
  }
  L.push('</COLLECTION>');
  L.push('<SETS ENTRIES="0"></SETS>');

  const root: Folder = { name: '$ROOT', children: [] };
  for (const p of lib.playlists) {
    let node = root;
    for (const seg of p.path) {
      let next = node.children.find(
        (c): c is { folder: Folder } => 'folder' in c && c.folder.name === seg,
      )?.folder;
      if (!next) {
        next = { name: seg, children: [] };
        node.children.push({ folder: next });
      }
      node = next;
    }
    node.children.push({ playlist: p });
  }
  const writeFolder = (f: Folder, path: string[]) => {
    L.push(
      `<NODE TYPE="FOLDER" NAME="${escapeXml(f.name)}"><SUBNODES COUNT="${f.children.length}">`,
    );
    for (const c of f.children) {
      if ('folder' in c) {
        writeFolder(c.folder, [...path, c.folder.name]);
        continue;
      }
      const p = c.playlist;
      L.push(`<NODE TYPE="PLAYLIST" NAME="${escapeXml(p.name)}">`);
      L.push(
        `<PLAYLIST ENTRIES="${p.trackLocations.length}" TYPE="LIST" UUID="${hashUuid([...path, p.name].join('\u0000'))}">`,
      );
      for (const loc of p.trackLocations) {
        const key = traktorPrimaryKey(pathToTraktorLocation(loc, opts));
        L.push(`<ENTRY><PRIMARYKEY TYPE="TRACK" KEY="${escapeXml(key)}"></PRIMARYKEY></ENTRY>`);
      }
      L.push('</PLAYLIST></NODE>');
    }
    L.push('</SUBNODES></NODE>');
  };
  L.push('<PLAYLISTS>');
  writeFolder(root, []);
  L.push('</PLAYLISTS>');
  L.push('</NML>');
  return L.join('\n') + '\n';
}
