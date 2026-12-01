/**
 * "Serato Markers2" GEOB payload (the object data inside the ID3 GEOB frame,
 * or the value of the MP4/FLAC tag). Reading/writing the container tag itself
 * is out of scope.
 *
 * ID3 layout: 0x01 0x01, then base64 text (72-char lines, padding chopped),
 * then NUL padding to at least 470 bytes. The decoded base64 is 0x01 0x01
 * followed by entries: ASCII name, NUL, u32 BE length, data; a lone NUL ends
 * the list. MP4/FLAC layout: base64 of
 * "application/octet-stream\0\0Serato Markers2\0" + the ID3 layout.
 *
 * Entries: COLOR (track color), CUE (hot cue: index, position ms, color,
 * label), LOOP (index, start/end ms, color, locked, label), BPMLOCK.
 * Colors here are the STORED values; see color.ts for display conversion.
 */

import type { InteropCue } from '../model.js';
import {
  ascii,
  base64Decode,
  concatBytes,
  readU32,
  seratoBase64Encode,
  writeU32,
} from './binary.js';
import {
  SERATO_NO_COLOR,
  seratoHotcueColorFromDisplayed,
  seratoHotcueColorToDisplayed,
  seratoTrackColorFromDisplayed,
  seratoTrackColorToDisplayed,
} from './color.js';

export type SeratoMarkers2Entry =
  | { type: 'COLOR'; color: number }
  | { type: 'CUE'; index: number; positionMs: number; color: number; label: string }
  | {
      type: 'LOOP';
      index: number;
      startMs: number;
      endMs: number;
      color: number;
      locked: boolean;
      label: string;
    }
  | { type: 'BPMLOCK'; locked: boolean }
  | { type: 'UNKNOWN'; name: string; data: Uint8Array };

export interface SeratoMarkers2 {
  entries: SeratoMarkers2Entry[];
}

export type SeratoTagFormat = 'id3' | 'mp4';

const MARKERS2_PREFIX = 'application/octet-stream\0\0Serato Markers2\0';
const MIN_ALLOCATED = 470;

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();

function readCString(b: Uint8Array, off: number): [string, number] {
  let end = off;
  while (end < b.length && b[end] !== 0) end++;
  return [utf8d.decode(b.subarray(off, end)), end + 1];
}

const rgb = (b: Uint8Array, off: number) => (b[off]! << 16) | (b[off + 1]! << 8) | b[off + 2]!;

function parseEntry(name: string, d: Uint8Array): SeratoMarkers2Entry {
  if (name === 'COLOR' && d.length === 4) return { type: 'COLOR', color: rgb(d, 1) };
  if (name === 'BPMLOCK' && d.length === 1) return { type: 'BPMLOCK', locked: d[0] !== 0 };
  if (name === 'CUE' && d.length >= 13) {
    return {
      type: 'CUE',
      index: d[1]!,
      positionMs: readU32(d, 2),
      color: rgb(d, 7),
      label: readCString(d, 12)[0],
    };
  }
  if (name === 'LOOP' && d.length >= 21) {
    return {
      type: 'LOOP',
      index: d[1]!,
      startMs: readU32(d, 2),
      endMs: readU32(d, 6),
      color: rgb(d, 15),
      locked: d[19] !== 0,
      label: readCString(d, 20)[0],
    };
  }
  return { type: 'UNKNOWN', name, data: d.slice() };
}

/** Parse the decoded inner entry list (starting with 0x01 0x01). */
export function parseMarkers2Inner(data: Uint8Array): SeratoMarkers2 {
  if (data.length < 2 || data[0] !== 1 || data[1] !== 1)
    throw new Error('Unknown Serato Markers2 inner version');
  const entries: SeratoMarkers2Entry[] = [];
  let off = 2;
  while (off < data.length) {
    const [name, next] = readCString(data, off);
    if (!name) break;
    if (next + 4 > data.length) break;
    const len = readU32(data, next);
    const start = next + 4;
    if (start + len > data.length) break;
    entries.push(parseEntry(name, data.subarray(start, start + len)));
    off = start + len;
  }
  return { entries };
}

function startsWith(b: Uint8Array, prefix: string): boolean {
  if (b.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (b[i] !== prefix.charCodeAt(i)) return false;
  return true;
}

/**
 * Decode a Markers2 payload. Auto-detects the ID3 form (starts with 0x01 0x01)
 * and the MP4/FLAC base64 form. Empty or all-NUL payloads decode to no entries.
 */
export function decodeMarkers2(payload: Uint8Array | string): SeratoMarkers2 {
  let b = typeof payload === 'string' ? ascii(payload) : payload;
  if (b.every((x) => x === 0)) return { entries: [] };
  if (!(b[0] === 1 && b[1] === 1)) {
    const outer = base64Decode(b);
    if (!startsWith(outer, MARKERS2_PREFIX)) throw new Error('Not a Serato Markers2 payload');
    b = outer.subarray(MARKERS2_PREFIX.length);
  }
  if (!(b[0] === 1 && b[1] === 1)) throw new Error('Unknown Serato Markers2 version');
  const inner = base64Decode(b.subarray(2));
  if (inner.length === 0) return { entries: [] };
  return parseMarkers2Inner(inner);
}

function dumpEntry(e: SeratoMarkers2Entry): [string, Uint8Array] {
  switch (e.type) {
    case 'COLOR':
      return [
        'COLOR',
        Uint8Array.of(0, (e.color >> 16) & 0xff, (e.color >> 8) & 0xff, e.color & 0xff),
      ];
    case 'BPMLOCK':
      return ['BPMLOCK', Uint8Array.of(e.locked ? 1 : 0)];
    case 'CUE': {
      const label = utf8.encode(e.label);
      const d = new Uint8Array(13 + label.length);
      d[1] = e.index;
      writeU32(d, 2, e.positionMs);
      d[7] = (e.color >> 16) & 0xff;
      d[8] = (e.color >> 8) & 0xff;
      d[9] = e.color & 0xff;
      d.set(label, 12);
      return ['CUE', d];
    }
    case 'LOOP': {
      const label = utf8.encode(e.label);
      const d = new Uint8Array(21 + label.length);
      d[1] = e.index;
      writeU32(d, 2, e.startMs);
      writeU32(d, 6, e.endMs);
      d.set([0xff, 0xff, 0xff, 0xff, 0x00], 10);
      d[15] = (e.color >> 16) & 0xff;
      d[16] = (e.color >> 8) & 0xff;
      d[17] = e.color & 0xff;
      d[19] = e.locked ? 1 : 0;
      d.set(label, 20);
      return ['LOOP', d];
    }
    case 'UNKNOWN':
      return [e.name, e.data];
  }
}

/** The decoded inner entry list (0x01 0x01, entries, terminating NUL). */
export function dumpMarkers2Inner(m: SeratoMarkers2): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(1, 1)];
  for (const e of m.entries) {
    const [name, data] = dumpEntry(e);
    const head = new Uint8Array(name.length + 5);
    head.set(ascii(name), 0);
    writeU32(head, name.length + 1, data.length);
    parts.push(head, data);
  }
  parts.push(Uint8Array.of(0));
  return concatBytes(parts);
}

function padTo(b: Uint8Array, minSize: number): Uint8Array {
  const size = Math.max(minSize, b.length + 1);
  const out = new Uint8Array(size);
  out.set(b, 0);
  return out;
}

export interface EncodeMarkers2Options {
  format?: SeratoTagFormat;
  /** Pre-allocated payload size to pad to (Serato uses >= 470). */
  allocatedSize?: number;
}

export function encodeMarkers2(m: SeratoMarkers2, opts: EncodeMarkers2Options = {}): Uint8Array {
  const body = concatBytes([
    Uint8Array.of(1, 1),
    ascii(seratoBase64Encode(dumpMarkers2Inner(m), true)),
  ]);
  const padded = padTo(body, opts.allocatedSize ?? MIN_ALLOCATED);
  if ((opts.format ?? 'id3') === 'id3') return padded;
  const outer = concatBytes([ascii(MARKERS2_PREFIX), padded]);
  return ascii(seratoBase64Encode(outer, false));
}

// ---------------------------------------------------------------------------
// Neutral model conversion

export interface SeratoMarkersInterop {
  cues: InteropCue[];
  /** Track color as DISPLAYED in Serato (0xRRGGBB), if set. */
  trackColor?: number;
  bpmLocked?: boolean;
}

/** Convert entries to neutral cues (seconds, displayed colors). */
export function markers2ToInterop(m: SeratoMarkers2): SeratoMarkersInterop {
  const out: SeratoMarkersInterop = { cues: [] };
  for (const e of m.entries) {
    if (e.type === 'COLOR') {
      const c = seratoTrackColorToDisplayed(e.color);
      if (c !== undefined) out.trackColor = c;
    } else if (e.type === 'BPMLOCK') {
      out.bpmLocked = e.locked;
    } else if (e.type === 'CUE') {
      const cue: InteropCue = { kind: 'hotcue', index: e.index, startSec: e.positionMs / 1000 };
      if (e.label) cue.label = e.label;
      const c = seratoHotcueColorToDisplayed(e.color);
      if (c !== undefined) cue.color = c;
      out.cues.push(cue);
    } else if (e.type === 'LOOP') {
      const cue: InteropCue = {
        kind: 'loop',
        index: e.index,
        startSec: e.startMs / 1000,
        endSec: e.endMs / 1000,
      };
      if (e.label) cue.label = e.label;
      if (e.color !== SERATO_NO_COLOR) cue.color = e.color;
      out.cues.push(cue);
    }
  }
  return out;
}

/**
 * Build Markers2 entries from neutral data. Only slot-bound hot cues and
 * loops are representable; other cue kinds are skipped. Pass `base` to keep
 * unknown entries (and loop lock flags) from an existing tag.
 */
export function interopToMarkers2(
  data: SeratoMarkersInterop,
  base?: SeratoMarkers2,
): SeratoMarkers2 {
  const entries: SeratoMarkers2Entry[] = [];
  entries.push({ type: 'COLOR', color: seratoTrackColorFromDisplayed(data.trackColor) });
  const ms = (s: number) => Math.max(0, Math.round(s * 1000));
  const baseLoops = base?.entries.filter((e) => e.type === 'LOOP') ?? [];
  for (const c of data.cues) {
    if (c.kind === 'hotcue' && c.index >= 0) {
      entries.push({
        type: 'CUE',
        index: c.index,
        positionMs: ms(c.startSec),
        color: c.color === undefined ? 0xcc0000 : seratoHotcueColorFromDisplayed(c.color),
        label: c.label ?? '',
      });
    }
  }
  for (const c of data.cues) {
    if (c.kind === 'loop' && c.index >= 0 && c.endSec !== undefined) {
      const prev = baseLoops.find((l) => l.index === c.index);
      entries.push({
        type: 'LOOP',
        index: c.index,
        startMs: ms(c.startSec),
        endMs: ms(c.endSec),
        color: c.color ?? 0x27aae1,
        locked: prev?.type === 'LOOP' ? prev.locked : false,
        label: c.label ?? '',
      });
    }
  }
  for (const e of base?.entries ?? []) if (e.type === 'UNKNOWN') entries.push(e);
  if (data.bpmLocked !== undefined) entries.push({ type: 'BPMLOCK', locked: data.bpmLocked });
  return { entries };
}
