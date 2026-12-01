/**
 * rekordbox XML ("DJ_PLAYLISTS", File > Export Collection in xml format).
 *
 * COLLECTION/TRACK attributes: Location (file://localhost/ URL, percent
 * encoded UTF-8), Name, Artist, Album, Genre, Comments, Year, Rating
 * (0/51/102/153/204/255), AverageBpm, Tonality, TotalTime (s), SampleRate,
 * BitRate (kbps), Colour (0xRRGGBB), PlayCount, DateAdded (yyyy-mm-dd).
 * Children: TEMPO (Inizio s, Bpm, Metro, Battito) and POSITION_MARK (Type
 * 0 cue / 1 fade-in / 2 fade-out / 3 load / 4 loop, Start/End s, Num -1 for
 * memory or 0..7 for hot, Red/Green/Blue, Name).
 * PLAYLISTS: NODE tree, Type 0 folder / 1 playlist, KeyType 0 TrackID or
 * 1 Location; root folder is named "ROOT".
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
  intToRgb,
  nonEmpty,
  parseHexColor,
  parseNum,
  rgbToInt,
  starsToByte,
} from './model.js';
import { fileUrlToPath, pathToFileUrl } from './paths.js';
import { attrs, child, childrenNamed, escapeXml, parseXml, type XmlElement } from './xml.js';

const TYPE_CUE = 0;
const TYPE_FADE_IN = 1;
const TYPE_FADE_OUT = 2;
const TYPE_LOAD = 3;
const TYPE_LOOP = 4;

function parseCue(el: XmlElement): InteropCue | undefined {
  const a = el.attrs;
  const type = parseNum(a.Type) ?? TYPE_CUE;
  const start = parseNum(a.Start);
  if (start === undefined) return undefined;
  const num = parseNum(a.Num) ?? -1;
  const end = parseNum(a.End);
  let cue: InteropCue;
  switch (type) {
    case TYPE_LOOP:
      cue = { kind: 'loop', index: num >= 0 ? num : -1, startSec: start };
      break;
    case TYPE_LOAD:
      cue = { kind: 'main', index: -1, startSec: start };
      break;
    case TYPE_FADE_IN:
      cue = { kind: 'intro', index: -1, startSec: start };
      break;
    case TYPE_FADE_OUT:
      cue = { kind: 'outro', index: -1, startSec: start };
      break;
    default:
      cue =
        num >= 0
          ? { kind: 'hotcue', index: num, startSec: start }
          : { kind: 'memory', index: -1, startSec: start };
  }
  if (end !== undefined) cue.endSec = end;
  const label = nonEmpty(a.Name);
  if (label !== undefined) cue.label = label;
  const r = parseNum(a.Red);
  const g = parseNum(a.Green);
  const b = parseNum(a.Blue);
  if (r !== undefined && g !== undefined && b !== undefined) cue.color = rgbToInt(r, g, b);
  return cue;
}

function parseTrack(el: XmlElement): InteropTrack | undefined {
  const a = el.attrs;
  if (!a.Location) return undefined;
  const t: InteropTrack = { location: fileUrlToPath(a.Location), cues: [] };
  const str = (k: keyof InteropTrack & string, v: string | undefined) => {
    const s = nonEmpty(v);
    if (s !== undefined) (t as unknown as Record<string, unknown>)[k] = s;
  };
  str('title', a.Name);
  str('artist', a.Artist);
  str('album', a.Album);
  str('genre', a.Genre);
  str('comment', a.Comments);
  str('key', a.Tonality);
  const year = parseNum(a.Year);
  if (year) t.year = year;
  const rating = parseNum(a.Rating);
  if (rating !== undefined) t.rating = byteToStars(rating);
  const bpm = parseNum(a.AverageBpm);
  if (bpm) t.bpm = bpm;
  const dur = parseNum(a.TotalTime);
  if (dur) t.durationSec = dur;
  const sr = parseNum(a.SampleRate);
  if (sr) t.sampleRate = sr;
  const br = parseNum(a.BitRate);
  if (br) t.bitrate = br;
  const color = parseHexColor(a.Colour);
  if (color !== undefined) t.color = color;
  const pc = parseNum(a.PlayCount);
  if (pc !== undefined) t.playCount = pc;
  str('dateAdded', a.DateAdded);

  const tempos: InteropTempoMarker[] = [];
  for (const tm of childrenNamed(el, 'TEMPO')) {
    const start = parseNum(tm.attrs.Inizio);
    const tbpm = parseNum(tm.attrs.Bpm);
    if (start === undefined || tbpm === undefined) continue;
    const marker: InteropTempoMarker = { startSec: start, bpm: tbpm };
    const meter = nonEmpty(tm.attrs.Metro);
    if (meter !== undefined) marker.meter = meter;
    const beat = parseNum(tm.attrs.Battito);
    if (beat !== undefined) marker.beatInBar = beat;
    tempos.push(marker);
  }
  if (tempos.length) {
    tempos.sort((x, y) => x.startSec - y.startSec);
    t.beatgrid = tempos;
    t.firstBeatSec = tempos[0]!.startSec;
  }
  for (const pm of childrenNamed(el, 'POSITION_MARK')) {
    const cue = parseCue(pm);
    if (cue) t.cues.push(cue);
  }
  return t;
}

function walkNodes(
  node: XmlElement,
  path: string[],
  idToLocation: Map<string, string>,
  out: InteropPlaylist[],
): void {
  for (const n of childrenNamed(node, 'NODE')) {
    const name = n.attrs.Name ?? '';
    if (n.attrs.Type === '0') {
      walkNodes(n, [...path, name], idToLocation, out);
      continue;
    }
    const byLocation = n.attrs.KeyType === '1';
    const trackLocations: string[] = [];
    for (const tr of childrenNamed(n, 'TRACK')) {
      const key = tr.attrs.Key;
      if (!key) continue;
      const loc = byLocation ? fileUrlToPath(key) : idToLocation.get(key);
      if (loc !== undefined) trackLocations.push(loc);
    }
    out.push({ name, path, trackLocations, kind: 'playlist' });
  }
}

export function parseRekordboxXml(xml: string): InteropLibrary {
  const root = parseXml(xml);
  if (root.name !== 'DJ_PLAYLISTS')
    throw new Error(`Not a rekordbox XML file (root <${root.name}>)`);
  const tracks: InteropTrack[] = [];
  const idToLocation = new Map<string, string>();
  const collection = child(root, 'COLLECTION');
  if (collection) {
    for (const el of childrenNamed(collection, 'TRACK')) {
      const t = parseTrack(el);
      if (!t) continue;
      tracks.push(t);
      if (el.attrs.TrackID) idToLocation.set(el.attrs.TrackID, t.location);
    }
  }
  const playlists: InteropPlaylist[] = [];
  const pl = child(root, 'PLAYLISTS');
  const rootNode = pl ? child(pl, 'NODE') : undefined;
  if (rootNode) walkNodes(rootNode, [], idToLocation, playlists);
  return { tracks, playlists };
}

// ---------------------------------------------------------------------------
// Writer

export interface RekordboxWriteOptions {
  /** PRODUCT element values. */
  productName?: string;
  productVersion?: string;
  company?: string;
}

function bpmStr(bpm: number): string {
  const s = fmtNum(bpm, 6);
  if (!s.includes('.')) return `${s}.00`;
  return s.split('.')[1]!.length < 2 ? `${s}0` : s;
}

function cueAttrs(cue: InteropCue): string {
  let type = TYPE_CUE;
  let num = -1;
  switch (cue.kind) {
    case 'hotcue':
      num = Math.max(0, cue.index);
      break;
    case 'loop':
      type = TYPE_LOOP;
      num = cue.index >= 0 ? cue.index : -1;
      break;
    case 'main':
      type = TYPE_LOAD;
      break;
    case 'intro':
      type = TYPE_FADE_IN;
      break;
    case 'outro':
      type = TYPE_FADE_OUT;
      break;
    case 'memory':
      break;
  }
  const rgb = cue.color !== undefined ? intToRgb(cue.color) : undefined;
  return attrs([
    ['Name', cue.label ?? ''],
    ['Type', type],
    ['Start', fmtNum(cue.startSec, 6)],
    ['End', cue.endSec !== undefined ? fmtNum(cue.endSec, 6) : undefined],
    ['Num', num],
    ['Red', rgb?.[0]],
    ['Green', rgb?.[1]],
    ['Blue', rgb?.[2]],
  ]);
}

interface FolderNode {
  name: string;
  folders: FolderNode[];
  /** Children in first-seen order: a subfolder (f) or a playlist (p). */
  order: Array<{ f: FolderNode } | { p: InteropPlaylist }>;
}

function buildTree(playlists: InteropPlaylist[]): FolderNode {
  const root: FolderNode = { name: 'ROOT', folders: [], order: [] };
  for (const p of playlists) {
    let node = root;
    for (const seg of p.path) {
      let next = node.folders.find((f) => f.name === seg);
      if (!next) {
        next = { name: seg, folders: [], order: [] };
        node.folders.push(next);
        node.order.push({ f: next });
      }
      node = next;
    }
    node.order.push({ p });
  }
  return root;
}

export function writeRekordboxXml(lib: InteropLibrary, opts: RekordboxWriteOptions = {}): string {
  const tracks = [...lib.tracks];
  const idByLocation = new Map<string, number>();
  tracks.forEach((t, i) => {
    if (!idByLocation.has(t.location)) idByLocation.set(t.location, i + 1);
  });
  // Playlist entries must reference a COLLECTION track; add stubs for strays.
  for (const p of lib.playlists) {
    for (const loc of p.trackLocations) {
      if (!idByLocation.has(loc)) {
        tracks.push({ location: loc, cues: [] });
        idByLocation.set(loc, tracks.length);
      }
    }
  }

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<DJ_PLAYLISTS Version="1.0.0">');
  lines.push(
    `  <PRODUCT${attrs([
      ['Name', opts.productName ?? 'MochaMix'],
      ['Version', opts.productVersion ?? '1.0.0'],
      ['Company', opts.company ?? 'MochaMix'],
    ])}/>`,
  );
  lines.push(`  <COLLECTION Entries="${tracks.length}">`);
  tracks.forEach((t, i) => {
    const head = attrs([
      ['TrackID', i + 1],
      ['Name', t.title ?? ''],
      ['Artist', t.artist ?? ''],
      ['Album', t.album ?? ''],
      ['Genre', t.genre ?? ''],
      ['TotalTime', t.durationSec !== undefined ? Math.round(t.durationSec) : undefined],
      ['Year', t.year],
      ['AverageBpm', t.bpm !== undefined ? bpmStr(t.bpm) : undefined],
      ['DateAdded', t.dateAdded],
      ['BitRate', t.bitrate],
      ['SampleRate', t.sampleRate],
      ['Comments', t.comment ?? ''],
      ['PlayCount', t.playCount],
      ['Rating', t.rating !== undefined ? starsToByte(t.rating) : undefined],
      ['Location', pathToFileUrl(t.location)],
      ['Tonality', t.key],
      ['Colour', t.color !== undefined ? `0x${hex6(t.color)}` : undefined],
    ]);
    const grid = t.beatgrid?.length
      ? t.beatgrid
      : t.firstBeatSec !== undefined && t.bpm
        ? [{ startSec: t.firstBeatSec, bpm: t.bpm }]
        : [];
    if (!grid.length && !t.cues.length) {
      lines.push(`    <TRACK${head}/>`);
      return;
    }
    lines.push(`    <TRACK${head}>`);
    for (const g of grid) {
      lines.push(
        `      <TEMPO${attrs([
          ['Inizio', fmtNum(g.startSec, 6)],
          ['Bpm', bpmStr(g.bpm)],
          ['Metro', g.meter ?? '4/4'],
          ['Battito', g.beatInBar ?? 1],
        ])}/>`,
      );
    }
    for (const c of t.cues) lines.push(`      <POSITION_MARK${cueAttrs(c)}/>`);
    lines.push('    </TRACK>');
  });
  lines.push('  </COLLECTION>');
  lines.push('  <PLAYLISTS>');
  const writeFolder = (node: FolderNode, indent: string) => {
    lines.push(
      `${indent}<NODE Type="0" Name="${escapeXml(node.name)}" Count="${node.order.length}">`,
    );
    for (const item of node.order) {
      if ('f' in item) writeFolder(item.f, `${indent}  `);
      else {
        const p = item.p;
        lines.push(
          `${indent}  <NODE Name="${escapeXml(p.name)}" Type="1" KeyType="0" Entries="${p.trackLocations.length}">`,
        );
        for (const loc of p.trackLocations)
          lines.push(`${indent}    <TRACK Key="${idByLocation.get(loc)}"/>`);
        lines.push(`${indent}  </NODE>`);
      }
    }
    lines.push(`${indent}</NODE>`);
  };
  writeFolder(buildTree(lib.playlists), '    ');
  lines.push('  </PLAYLISTS>');
  lines.push('</DJ_PLAYLISTS>');
  return lines.join('\n') + '\n';
}
