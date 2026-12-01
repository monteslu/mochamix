/**
 * Reader for rekordbox track analysis files (ANLZnnnn.DAT / .EXT under
 * PIONEER/USBANLZ), per Deep Symmetry's crate-digger rekordbox_anlz.ksy.
 *
 * Big-endian. A "PMAI" file header (magic, header length, file length) is
 * followed by tagged sections, each with a 12-byte header: fourcc, header
 * length, total tag length. The tag body starts right after those 12 bytes.
 *
 * Parsed tags:
 * - PPTH: audio file path (UTF-16BE).
 * - PQTZ: beat grid, one entry per beat (beat in bar, tempo * 100, time ms).
 * - PCOB: memory or hot cue list (older format, .DAT), PCPT entries.
 * - PCO2: extended memory or hot cue list (.EXT), PCP2 entries with hot cue
 *   RGB color, memory cue color id and a UTF-16BE comment.
 * Waveform, VBR index, song structure and every other tag are skipped.
 */

import type { InteropCue, InteropTempoMarker } from '../model.js';
import { rgbToInt, roundTo } from '../model.js';
import { ByteReader, decodeUtf16 } from './bytes.js';
import { rekordboxColorFromId } from './pdb.js';

export class RekordboxAnlzError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RekordboxAnlzError';
  }
}

export const ANLZ_TAG = {
  PMAI: 0x504d4149,
  PPTH: 0x50505448,
  PQTZ: 0x5051545a,
  PCOB: 0x50434f42,
  PCO2: 0x50434f32,
  PCPT: 0x50435054,
  PCP2: 0x50435032,
} as const;

export interface AnlzBeat {
  /** Position within the bar, 1 = downbeat. */
  beatInBar: number;
  /** Tempo at this beat, BPM * 100. */
  tempo: number;
  /** Milliseconds at normal pitch. */
  timeMs: number;
}

export interface AnlzCue {
  /** Which list the entry came from. */
  list: 'memory' | 'hot';
  /** Source tag. */
  source: 'PCOB' | 'PCO2';
  /** 0 for memory cues, 1-based hot cue number (1 = A) otherwise. */
  hotCue: number;
  type: 'cue' | 'loop';
  timeMs: number;
  /** Loop end in ms (loops only). */
  loopTimeMs?: number;
  /** PCOB status: 0 disabled, 1 enabled, 4 active loop. */
  status?: number;
  /** PCO2: colors-table id (memory cues and loops). */
  colorId?: number;
  /** PCO2: hot cue palette code and display color (0xRRGGBB). */
  colorCode?: number;
  color?: number;
  /** PCO2: the DJ's comment / cue name. */
  comment?: string;
  /** PCO2: quantized loop length in beats, as numerator/denominator. */
  loopNumerator?: number;
  loopDenominator?: number;
}

export interface AnlzFile {
  /** Audio path from the PPTH tag, if present. */
  path?: string;
  /** PQTZ beats, if present. */
  beats?: AnlzBeat[];
  /** PCOB and PCO2 entries in file order. */
  cues: AnlzCue[];
  /** fourcc strings of every tag seen (including skipped ones). */
  tags: string[];
}

function fourccString(v: number): string {
  return String.fromCharCode((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function parsePqtz(r: ByteReader, body: number, end: number): AnlzBeat[] {
  const count = r.u32be(body + 8, 'PQTZ beat count');
  const beats: AnlzBeat[] = [];
  if (body + 12 + count * 8 > end) {
    throw new RekordboxAnlzError(`PQTZ claims ${count} beats but its tag is too short`);
  }
  for (let i = 0; i < count; i++) {
    const o = body + 12 + i * 8;
    beats.push({ beatInBar: r.u16be(o), tempo: r.u16be(o + 2), timeMs: r.u32be(o + 4) });
  }
  return beats;
}

function parsePcob(r: ByteReader, body: number, end: number, out: AnlzCue[]): void {
  const list = r.u32be(body, 'PCOB list type') === 1 ? 'hot' : 'memory';
  const count = r.u16be(body + 6, 'PCOB cue count');
  let o = body + 12;
  for (let i = 0; i < count && o < end; i++) {
    if (r.u32be(o, 'PCPT magic') !== ANLZ_TAG.PCPT) {
      throw new RekordboxAnlzError(`PCOB entry ${i} at offset ${o} is not a PCPT entry`);
    }
    const lenEntry = r.u32be(o + 8, 'PCPT length');
    if (lenEntry < 40 || o + lenEntry > end) {
      throw new RekordboxAnlzError(`PCPT entry ${i} at offset ${o} has a bad length ${lenEntry}`);
    }
    const type = r.u8(o + 28) === 2 ? 'loop' : 'cue';
    const cue: AnlzCue = {
      list,
      source: 'PCOB',
      hotCue: r.u32be(o + 12),
      status: r.u32be(o + 16),
      type,
      timeMs: r.u32be(o + 32),
    };
    if (type === 'loop') cue.loopTimeMs = r.u32be(o + 36);
    out.push(cue);
    o += lenEntry;
  }
}

function parsePco2(r: ByteReader, body: number, end: number, out: AnlzCue[]): void {
  const list = r.u32be(body, 'PCO2 list type') === 1 ? 'hot' : 'memory';
  const count = r.u16be(body + 4, 'PCO2 cue count');
  let o = body + 8;
  for (let i = 0; i < count && o < end; i++) {
    if (r.u32be(o, 'PCP2 magic') !== ANLZ_TAG.PCP2) {
      throw new RekordboxAnlzError(`PCO2 entry ${i} at offset ${o} is not a PCP2 entry`);
    }
    const lenEntry = r.u32be(o + 8, 'PCP2 length');
    if (lenEntry < 40 || o + lenEntry > end) {
      throw new RekordboxAnlzError(`PCP2 entry ${i} at offset ${o} has a bad length ${lenEntry}`);
    }
    const type = r.u8(o + 16) === 2 ? 'loop' : 'cue';
    const cue: AnlzCue = {
      list,
      source: 'PCO2',
      hotCue: r.u32be(o + 12),
      type,
      timeMs: r.u32be(o + 20),
    };
    if (type === 'loop') cue.loopTimeMs = r.u32be(o + 24);
    cue.colorId = r.u8(o + 28);
    const num = r.u16be(o + 36);
    const den = r.u16be(o + 38);
    if (num && den) {
      cue.loopNumerator = num;
      cue.loopDenominator = den;
    }
    let lenComment = 0;
    if (lenEntry > 43) {
      lenComment = r.u32be(o + 40, 'PCP2 comment length');
      if (44 + lenComment > lenEntry) {
        throw new RekordboxAnlzError(`PCP2 entry ${i} comment length ${lenComment} overruns the entry`);
      }
      const text = decodeUtf16(r.slice(o + 44, lenComment, 'PCP2 comment'), false);
      if (text) cue.comment = text;
    }
    const rest = lenEntry - lenComment;
    const c = o + 44 + lenComment;
    if (rest > 44) cue.colorCode = r.u8(c);
    if (rest > 47) {
      const rgb = rgbToInt(r.u8(c + 1), r.u8(c + 2), r.u8(c + 3));
      if (rgb !== 0 || cue.colorCode) cue.color = rgb;
    }
    out.push(cue);
    o += lenEntry;
  }
}

/** Parse an ANLZ .DAT/.EXT/.2EX file. Throws RekordboxAnlzError or TruncatedDataError on corrupt data. */
export function parseAnlz(bytes: Uint8Array, label = 'ANLZ file'): AnlzFile {
  const r = new ByteReader(bytes, label);
  if (r.length < 12) {
    throw new RekordboxAnlzError(`${label} is truncated: needs a 12-byte PMAI header, got ${r.length} bytes`);
  }
  if (r.u32be(0) !== ANLZ_TAG.PMAI) {
    throw new RekordboxAnlzError(`${label} is not a rekordbox analysis file (missing PMAI magic)`);
  }
  const lenHeader = r.u32be(4);
  const lenFile = r.u32be(8);
  if (lenFile > r.length) {
    throw new RekordboxAnlzError(
      `${label} is truncated: header says ${lenFile} bytes, got ${r.length}`,
    );
  }
  const out: AnlzFile = { cues: [], tags: [] };
  let o = lenHeader;
  const end = lenFile || r.length;
  while (o + 12 <= end) {
    const fourcc = r.u32be(o);
    const lenTag = r.u32be(o + 8);
    if (lenTag < 12 || o + lenTag > end) {
      throw new RekordboxAnlzError(
        `${label} is truncated or corrupt: tag ${fourccString(fourcc)} at offset ${o} claims ${lenTag} bytes`,
      );
    }
    out.tags.push(fourccString(fourcc));
    const body = o + 12;
    const tagEnd = o + lenTag;
    switch (fourcc) {
      case ANLZ_TAG.PPTH: {
        const len = r.u32be(body, 'PPTH length');
        if (len > 1) out.path = decodeUtf16(r.slice(body + 4, len - 2, 'PPTH path'), false);
        break;
      }
      case ANLZ_TAG.PQTZ:
        out.beats = parsePqtz(r, body, tagEnd);
        break;
      case ANLZ_TAG.PCOB:
        parsePcob(r, body, tagEnd, out.cues);
        break;
      case ANLZ_TAG.PCO2:
        parsePco2(r, body, tagEnd, out.cues);
        break;
      default:
        break;
    }
    o = tagEnd;
  }
  return out;
}

/**
 * Collapse a per-beat grid into tempo markers: one at the first beat and one
 * wherever the tempo changes.
 */
export function anlzBeatsToTempoMarkers(beats: readonly AnlzBeat[]): InteropTempoMarker[] {
  const out: InteropTempoMarker[] = [];
  let last = -1;
  for (const b of beats) {
    if (b.tempo === last) continue;
    last = b.tempo;
    const m: InteropTempoMarker = { startSec: b.timeMs / 1000, bpm: roundTo(b.tempo / 100, 2) };
    if (b.beatInBar >= 1) m.beatInBar = b.beatInBar;
    out.push(m);
  }
  return out;
}

/**
 * Merge the cue lists of a track's analysis files into neutral cues. For each
 * list (memory, hot) PCO2 entries win when any exist, since they carry colors
 * and names; otherwise PCOB entries are used. Result is sorted by time.
 */
export function anlzToInteropCues(files: readonly AnlzFile[]): InteropCue[] {
  const all = files.flatMap((f) => f.cues);
  const pick = (list: 'memory' | 'hot') => {
    const ext = all.filter((c) => c.list === list && c.source === 'PCO2');
    return ext.length ? ext : all.filter((c) => c.list === list && c.source === 'PCOB');
  };
  const out: InteropCue[] = [];
  for (const c of [...pick('hot'), ...pick('memory')]) {
    const isHot = c.list === 'hot' && c.hotCue > 0;
    const index = isHot ? c.hotCue - 1 : -1;
    const cue: InteropCue =
      c.type === 'loop'
        ? { kind: 'loop', index, startSec: c.timeMs / 1000 }
        : isHot
          ? { kind: 'hotcue', index, startSec: c.timeMs / 1000 }
          : { kind: 'memory', index: -1, startSec: c.timeMs / 1000 };
    if (c.type === 'loop' && c.loopTimeMs !== undefined) cue.endSec = c.loopTimeMs / 1000;
    if (c.comment) cue.label = c.comment;
    const color = c.color ?? (c.colorId ? rekordboxColorFromId(c.colorId) : undefined);
    if (color !== undefined) cue.color = color;
    out.push(cue);
  }
  out.sort((a, b) => a.startSec - b.startSec || a.index - b.index);
  return out;
}
