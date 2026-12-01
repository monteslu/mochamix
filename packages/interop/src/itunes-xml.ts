/**
 * Apple Music / iTunes "Library.xml" (XML property list). Import only.
 *
 * Tracks dict: Location (file:// URL), Name, Artist, Album, Genre, Comments,
 * Year, BPM, Rating (0..100, 20 per star; skipped when "Rating Computed"),
 * Play Count, Date Added, Total Time (ms), Sample Rate, Bit Rate.
 * Playlists array: skips Master and "Distinguished Kind" (built-in) lists;
 * "Folder" entries become path segments via "Parent Persistent ID".
 */

import type { InteropLibrary, InteropPlaylist, InteropTrack } from './model.js';
import { fileUrlToPath } from './paths.js';
import { parseXml, type XmlElement } from './xml.js';

export type PlistValue = string | number | boolean | Date | Uint8Array | PlistValue[] | PlistDict;
export interface PlistDict {
  [key: string]: PlistValue;
}

function plistValue(el: XmlElement): PlistValue {
  switch (el.name) {
    case 'dict': {
      const out: PlistDict = {};
      const kids = el.children;
      for (let i = 0; i + 1 < kids.length; i += 2) {
        const k = kids[i]!;
        if (k.name !== 'key') {
          i--;
          continue;
        }
        out[k.text] = plistValue(kids[i + 1]!);
      }
      return out;
    }
    case 'array':
      return el.children.map(plistValue);
    case 'string':
    case 'key':
      return el.text;
    case 'integer':
    case 'real':
      return Number(el.text.trim());
    case 'true':
      return true;
    case 'false':
      return false;
    case 'date':
      return new Date(el.text.trim());
    case 'data': {
      const bin = atob(el.text.replace(/\s+/g, ''));
      return Uint8Array.from(bin, (c) => c.charCodeAt(0));
    }
    default:
      return el.text;
  }
}

/** Parse any XML property list to plain JS values. */
export function parsePlist(xml: string): PlistValue {
  const root = parseXml(xml);
  const top = root.name === 'plist' ? root.children[0] : root;
  if (!top) throw new Error('Empty plist');
  return plistValue(top);
}

const isDict = (v: PlistValue | undefined): v is PlistDict =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  !(v instanceof Uint8Array);
const str = (v: PlistValue | undefined): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;
const num = (v: PlistValue | undefined): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function toTrack(d: PlistDict): InteropTrack | undefined {
  const loc = str(d.Location);
  if (!loc || !/^file:/i.test(loc)) return undefined;
  const t: InteropTrack = { location: fileUrlToPath(loc), cues: [] };
  const set = <K extends keyof InteropTrack>(k: K, v: InteropTrack[K] | undefined) => {
    if (v !== undefined) t[k] = v;
  };
  set('title', str(d.Name));
  set('artist', str(d.Artist));
  set('album', str(d.Album));
  set('genre', str(d.Genre));
  set('comment', str(d.Comments));
  set('year', num(d.Year));
  const bpm = num(d.BPM);
  if (bpm) t.bpm = bpm;
  const rating = num(d.Rating);
  if (rating !== undefined && d['Rating Computed'] !== true)
    t.rating = Math.max(0, Math.min(5, Math.round(rating / 20)));
  set('playCount', num(d['Play Count']));
  const added = d['Date Added'];
  if (added instanceof Date && !Number.isNaN(added.getTime())) t.dateAdded = added.toISOString();
  const ms = num(d['Total Time']);
  if (ms) t.durationSec = ms / 1000;
  set('sampleRate', num(d['Sample Rate']));
  set('bitrate', num(d['Bit Rate']));
  return t;
}

export function parseItunesXml(xml: string): InteropLibrary {
  const top = parsePlist(xml);
  if (!isDict(top)) throw new Error('Not an iTunes library plist');
  const tracks: InteropTrack[] = [];
  const idToLocation = new Map<string, string>();
  const trackDict = top.Tracks;
  if (isDict(trackDict)) {
    for (const [id, v] of Object.entries(trackDict)) {
      if (!isDict(v)) continue;
      const t = toTrack(v);
      if (!t) continue;
      tracks.push(t);
      idToLocation.set(String(num(v['Track ID']) ?? id), t.location);
    }
  }

  const playlists: InteropPlaylist[] = [];
  const raw = Array.isArray(top.Playlists) ? top.Playlists.filter(isDict) : [];
  const folders = new Map<string, { name: string; parent?: string }>();
  for (const p of raw) {
    const pid = str(p['Playlist Persistent ID']);
    if (p.Folder === true && pid)
      folders.set(pid, { name: str(p.Name) ?? '', parent: str(p['Parent Persistent ID']) });
  }
  const folderPath = (parent: string | undefined): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    while (parent && folders.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      const f = folders.get(parent)!;
      out.unshift(f.name);
      parent = f.parent;
    }
    return out;
  };
  for (const p of raw) {
    if (p.Master === true || p['Distinguished Kind'] !== undefined || p.Folder === true) continue;
    const items = Array.isArray(p['Playlist Items']) ? p['Playlist Items'] : [];
    const trackLocations: string[] = [];
    for (const it of items) {
      if (!isDict(it)) continue;
      const id = num(it['Track ID']);
      const loc = id !== undefined ? idToLocation.get(String(id)) : undefined;
      if (loc !== undefined) trackLocations.push(loc);
    }
    playlists.push({
      name: str(p.Name) ?? '',
      path: folderPath(str(p['Parent Persistent ID'])),
      trackLocations,
      kind: 'playlist',
    });
  }
  return { tracks, playlists };
}
