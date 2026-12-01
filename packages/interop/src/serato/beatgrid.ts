/**
 * "Serato BeatGrid" GEOB payload. ID3 layout: u16 BE version 0x0100, u32 BE
 * marker count, then count-1 non-terminal markers (f32 position s, u32
 * beats until next marker) and one terminal marker (f32 position s, f32
 * bpm), then one footer byte of unknown meaning (kept for round-trip).
 * MP4/FLAC layout: base64 of "application/octet-stream\0\0Serato BeatGrid\0"
 * + the ID3 layout, followed by one extra trailing character.
 */

import type { InteropTempoMarker } from '../model.js';
import { ascii, base64Decode, concatBytes, seratoBase64Encode } from './binary.js';
import type { SeratoTagFormat } from './markers2.js';

export type SeratoBeatgridMarker =
  | { positionSec: number; beatsTillNextMarker: number; bpm?: undefined }
  | { positionSec: number; bpm: number; beatsTillNextMarker?: undefined };

export interface SeratoBeatgrid {
  /** Non-terminal markers first, terminal marker (with bpm) last. */
  markers: SeratoBeatgridMarker[];
  footer: number;
}

const BEATGRID_PREFIX = 'application/octet-stream\0\0Serato BeatGrid\0';

function startsWith(b: Uint8Array, prefix: string): boolean {
  if (b.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (b[i] !== prefix.charCodeAt(i)) return false;
  return true;
}

function decodeId3(b: Uint8Array): SeratoBeatgrid | undefined {
  if (b.length < 6) return undefined;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint16(0) !== 0x0100) throw new Error('Unknown Serato BeatGrid version');
  const count = dv.getUint32(2);
  if (count === 0) return undefined;
  if (6 + count * 8 > b.length) throw new Error('Truncated Serato BeatGrid');
  const markers: SeratoBeatgridMarker[] = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 8;
    const positionSec = dv.getFloat32(off);
    if (i < count - 1) markers.push({ positionSec, beatsTillNextMarker: dv.getUint32(off + 4) });
    else markers.push({ positionSec, bpm: dv.getFloat32(off + 4) });
  }
  const footerOff = 6 + count * 8;
  return { markers, footer: footerOff < b.length ? b[footerOff]! : 0 };
}

/** Decode a BeatGrid payload (ID3 or MP4/FLAC form). Undefined if empty. */
export function decodeBeatgrid(payload: Uint8Array | string): SeratoBeatgrid | undefined {
  const b = typeof payload === 'string' ? ascii(payload) : payload;
  if (b.length === 0 || b.every((x) => x === 0)) return undefined;
  if (b[0] === 0x01 && b[1] === 0x00) return decodeId3(b);
  // MP4/FLAC: drop the extra trailing character before decoding.
  const outer = base64Decode(b.subarray(0, b.length - 1));
  if (!startsWith(outer, BEATGRID_PREFIX)) throw new Error('Not a Serato BeatGrid payload');
  return decodeId3(outer.subarray(BEATGRID_PREFIX.length));
}

export function encodeBeatgrid(grid: SeratoBeatgrid, format: SeratoTagFormat = 'id3'): Uint8Array {
  const n = grid.markers.length;
  const b = new Uint8Array(6 + n * 8 + 1);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, 0x0100);
  dv.setUint32(2, n);
  grid.markers.forEach((m, i) => {
    const off = 6 + i * 8;
    dv.setFloat32(off, m.positionSec);
    if (i < n - 1) dv.setUint32(off + 4, m.beatsTillNextMarker ?? 0);
    else dv.setFloat32(off + 4, m.bpm ?? 0);
  });
  b[6 + n * 8] = grid.footer & 0xff;
  if (format === 'id3') return b;
  return ascii(`${seratoBase64Encode(concatBytes([ascii(BEATGRID_PREFIX), b]), false)}A`);
}

/** Convert to neutral tempo markers. Non-terminal BPM comes from the beat span to the next marker. */
export function beatgridToTempoMarkers(grid: SeratoBeatgrid): InteropTempoMarker[] {
  const out: InteropTempoMarker[] = [];
  grid.markers.forEach((m, i) => {
    if (m.bpm !== undefined) {
      out.push({ startSec: m.positionSec, bpm: m.bpm });
      return;
    }
    const next = grid.markers[i + 1];
    const span = next ? next.positionSec - m.positionSec : 0;
    const bpm = span > 0 ? (60 * (m.beatsTillNextMarker ?? 0)) / span : 0;
    out.push({ startSec: m.positionSec, bpm });
  });
  return out;
}

/** Build a Serato grid from neutral tempo markers (beats between markers rounded). */
export function tempoMarkersToBeatgrid(markers: InteropTempoMarker[], footer = 0): SeratoBeatgrid {
  const sorted = [...markers].sort((a, b) => a.startSec - b.startSec);
  const out: SeratoBeatgridMarker[] = sorted.map((m, i) => {
    const next = sorted[i + 1];
    if (!next) return { positionSec: m.startSec, bpm: m.bpm };
    const beats = Math.max(1, Math.round(((next.startSec - m.startSec) * m.bpm) / 60));
    return { positionSec: m.startSec, beatsTillNextMarker: beats };
  });
  return { markers: out, footer };
}
