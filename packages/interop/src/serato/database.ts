/**
 * Serato `_Serato_/database V2` (import only). Same field container as crates:
 * "vrsn" then one "otrk" per track holding text fields (UTF-16BE): pfil path,
 * tsng title, tart artist, talb album, tgen genre, tcom comment, ttyr year,
 * tlen length, tbit bitrate, tsmp sample rate, tbpm, tkey; plus u32 "uadd"
 * (date added, POSIX seconds). Paths are relative to the volume root.
 */

import type { InteropTrack } from '../model.js';
import { nonEmpty } from '../model.js';
import { decodeUtf16be, readFields, readU32 } from './binary.js';
import { seratoPathToAbsolute } from './crate.js';

function num(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const m = /-?\d+(?:\.\d+)?/.exec(s);
  return m ? Number(m[0]) : undefined;
}

/** "05:32.15", "5:32", "332.1" to seconds. */
function parseLength(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const parts = s.trim().split(':');
  if (parts.length === 1) return num(parts[0]);
  let total = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isFinite(v)) return undefined;
    total = total * 60 + v;
  }
  return total;
}

/** "44.1k" or "44100" to Hz. */
function parseSampleRate(s: string | undefined): number | undefined {
  const v = num(s);
  if (v === undefined) return undefined;
  return /k/i.test(s!) || v < 1000 ? Math.round(v * 1000) : v;
}

export function parseSeratoDatabase(bytes: Uint8Array, volumeRoot = '/'): InteropTrack[] {
  const tracks: InteropTrack[] = [];
  for (const f of readFields(bytes)) {
    if (f.tag !== 'otrk') continue;
    const text: Record<string, string> = {};
    let added: number | undefined;
    for (const sf of readFields(f.data)) {
      if (sf.tag === 'uadd' && sf.data.length === 4) added = readU32(sf.data, 0);
      else if (sf.tag[0] === 't' || sf.tag[0] === 'p') text[sf.tag] = decodeUtf16be(sf.data);
    }
    const pfil = text.pfil;
    if (!pfil) continue;
    const t: InteropTrack = { location: seratoPathToAbsolute(pfil, volumeRoot), cues: [] };
    const set = <K extends keyof InteropTrack>(k: K, v: InteropTrack[K] | undefined) => {
      if (v !== undefined) t[k] = v;
    };
    set('title', nonEmpty(text.tsng));
    set('artist', nonEmpty(text.tart));
    set('album', nonEmpty(text.talb));
    set('genre', nonEmpty(text.tgen));
    set('comment', nonEmpty(text.tcom));
    set('key', nonEmpty(text.tkey));
    const year = num(text.ttyr);
    if (year) t.year = year;
    const bpm = num(text.tbpm);
    if (bpm) t.bpm = bpm;
    set('durationSec', parseLength(text.tlen));
    const br = num(text.tbit);
    if (br) t.bitrate = Math.round(br);
    set('sampleRate', parseSampleRate(text.tsmp));
    if (added) t.dateAdded = new Date(added * 1000).toISOString();
    tracks.push(t);
  }
  return tracks;
}
