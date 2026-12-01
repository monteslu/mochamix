/**
 * TEST-ONLY builders for synthetic rekordbox export.pdb and ANLZ files,
 * written straight from the crate-digger .ksy layouts. Not exported from the
 * package index.
 */

// ---------------------------------------------------------------- helpers

class Buf {
  bytes: number[] = [];
  get length(): number {
    return this.bytes.length;
  }
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16le(v: number): this {
    return this.u8(v).u8(v >> 8);
  }
  u32le(v: number): this {
    return this.u16le(v & 0xffff).u16le(v >>> 16);
  }
  u16be(v: number): this {
    return this.u8(v >> 8).u8(v);
  }
  u32be(v: number): this {
    return this.u16be(v >>> 16).u16be(v & 0xffff);
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.bytes.push(b[i]! & 0xff);
    return this;
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.bytes.push(0);
    return this;
  }
  ascii(s: string): this {
    for (let i = 0; i < s.length; i++) this.bytes.push(s.charCodeAt(i) & 0xff);
    return this;
  }
  utf16be(s: string): this {
    for (let i = 0; i < s.length; i++) this.u16be(s.charCodeAt(i));
    return this;
  }
  setU16le(off: number, v: number): void {
    this.bytes[off] = v & 0xff;
    this.bytes[off + 1] = (v >> 8) & 0xff;
  }
  out(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

// ---------------------------------------------------------------- DeviceSQL strings

export type StringEncoding = 'auto' | 'short' | 'longAscii' | 'utf16';

/** Encode a DeviceSQL string. 'auto' = short ASCII when possible, else UTF-16LE. */
export function deviceSqlString(s: string, enc: StringEncoding = 'auto'): Uint8Array {
  const isAscii = [...s].every((ch) => ch.charCodeAt(0) < 0x80);
  let kind = enc;
  if (kind === 'auto') kind = isAscii && s.length <= 126 ? 'short' : isAscii ? 'longAscii' : 'utf16';
  const b = new Buf();
  if (kind === 'short') {
    if (s.length > 126) throw new Error('short DeviceSQL string too long');
    b.u8(((s.length + 1) << 1) | 1).ascii(s);
  } else if (kind === 'longAscii') {
    b.u8(0x40).u16le(s.length + 4).u8(0).ascii(s);
  } else {
    b.u8(0x90).u16le(s.length * 2 + 4).u8(0);
    for (let i = 0; i < s.length; i++) b.u16le(s.charCodeAt(i));
  }
  return b.out();
}

type Str = string | { text: string; enc: StringEncoding };
const enc = (s: Str) => (typeof s === 'string' ? deviceSqlString(s) : deviceSqlString(s.text, s.enc));

// ---------------------------------------------------------------- pdb rows

export interface TrackSpec {
  id: number;
  title: Str;
  filePath: string;
  analyzePath?: string;
  artistId?: number;
  albumId?: number;
  genreId?: number;
  keyId?: number;
  colorId?: number;
  tempo?: number;
  duration?: number;
  rating?: number;
  sampleRate?: number;
  bitrate?: number;
  year?: number;
  playCount?: number;
  comment?: Str;
  dateAdded?: string;
}

export function trackRow(t: TrackSpec): Uint8Array {
  const b = new Buf();
  b.u16le(0x24).u16le(0); // magic, index_shift
  b.u32le(0); // bitmask
  b.u32le(t.sampleRate ?? 0);
  b.u32le(0); // composer_id
  b.u32le(1234567); // file_size
  b.u32le(0).u16le(19048).u16le(30967);
  b.u32le(0); // artwork_id
  b.u32le(t.keyId ?? 0);
  b.u32le(0); // original_artist_id
  b.u32le(0); // label_id
  b.u32le(0); // remixer_id
  b.u32le(t.bitrate ?? 0);
  b.u32le(1); // track_number
  b.u32le(t.tempo ?? 0);
  b.u32le(t.genreId ?? 0);
  b.u32le(t.albumId ?? 0);
  b.u32le(t.artistId ?? 0);
  b.u32le(t.id);
  b.u16le(0); // disc_number
  b.u16le(t.playCount ?? 0);
  b.u16le(t.year ?? 0);
  b.u16le(16); // sample_depth
  b.u16le(t.duration ?? 0);
  b.u16le(41);
  b.u8(t.colorId ?? 0);
  b.u8(t.rating ?? 0);
  b.u16le(1).u16le(3);
  if (b.length !== 0x5e) throw new Error(`track row header is ${b.length}, expected 0x5e`);
  const strings: Str[] = new Array<Str>(21).fill('');
  strings[10] = t.dateAdded ?? '';
  strings[14] = t.analyzePath ?? '';
  strings[16] = t.comment ?? '';
  strings[17] = t.title;
  strings[19] = t.filePath.split('/').pop() ?? '';
  strings[20] = t.filePath;
  const offsetsAt = b.length;
  b.zeros(42);
  strings.forEach((s, i) => {
    b.setU16le(offsetsAt + i * 2, b.length);
    b.raw(enc(s));
  });
  return b.out();
}

export function artistRow(id: number, name: Str): Uint8Array {
  return new Buf().u16le(0x60).u16le(0).u32le(id).u8(3).u8(10).raw(enc(name)).out();
}

/** Artist row using the 0x64 subtype with a far (u16) name offset. */
export function artistRowFar(id: number, name: Str): Uint8Array {
  return new Buf().u16le(0x64).u16le(0).u32le(id).u8(3).u8(0).u16le(12).raw(enc(name)).out();
}

export function albumRow(id: number, artistId: number, name: Str): Uint8Array {
  return new Buf().u16le(0x80).u16le(0).u32le(0).u32le(artistId).u32le(id).u32le(0).u8(3).u8(22).raw(enc(name)).out();
}

export function genreRow(id: number, name: Str): Uint8Array {
  return new Buf().u32le(id).raw(enc(name)).out();
}

export function keyRow(id: number, name: Str): Uint8Array {
  return new Buf().u32le(id).u32le(id).raw(enc(name)).out();
}

export function colorRow(id: number, name: Str): Uint8Array {
  return new Buf().zeros(5).u16le(id).u8(0).raw(enc(name)).out();
}

export function playlistTreeRow(id: number, parentId: number, sortOrder: number, isFolder: boolean, name: Str): Uint8Array {
  return new Buf().u32le(parentId).u32le(0).u32le(sortOrder).u32le(id).u32le(isFolder ? 1 : 0).raw(enc(name)).out();
}

export function playlistEntryRow(entryIndex: number, trackId: number, playlistId: number): Uint8Array {
  return new Buf().u32le(entryIndex).u32le(trackId).u32le(playlistId).out();
}

// ---------------------------------------------------------------- pdb pages

export interface PageSpec {
  rows: Uint8Array[];
  /** Rows (by index) whose presence bit is cleared (deleted rows). */
  absent?: number[];
  /** Page flags; 0x24 = data page (default), 0x44 = "strange" non-data page. */
  flags?: number;
  /** Override the page type written in the page header. */
  pageType?: number;
}

export interface TableSpec {
  type: number;
  pages: PageSpec[];
}

export const PAGE_SIZE = 4096;

function buildPage(index: number, type: number, next: number, p: PageSpec): Uint8Array {
  const page = new Uint8Array(PAGE_SIZE);
  const dv = new DataView(page.buffer);
  const n = p.rows.length;
  dv.setUint32(4, index, true);
  dv.setUint32(8, p.pageType ?? type, true);
  dv.setUint32(12, next, true);
  dv.setUint32(16, 1, true);
  const bits = (n & 0x1fff) | ((n & 0x7ff) << 13);
  page[24] = bits & 0xff;
  page[25] = (bits >> 8) & 0xff;
  page[26] = (bits >> 16) & 0xff;
  page[27] = p.flags ?? 0x24;
  let heap = 0;
  const groups = Math.ceil(n / 16);
  const indexBytes = groups * 0x24;
  for (let i = 0; i < n; i++) {
    const row = p.rows[i]!;
    const at = 0x28 + heap;
    if (at + row.length > PAGE_SIZE - indexBytes) throw new Error('page overflow in test builder');
    page.set(row, at);
    const g = Math.floor(i / 16);
    const r = i % 16;
    const base = PAGE_SIZE - g * 0x24;
    dv.setUint16(base - 6 - 2 * r, heap, true);
    if (!p.absent?.includes(i)) dv.setUint16(base - 4, dv.getUint16(base - 4, true) | (1 << r), true);
    heap += row.length;
    heap = (heap + 3) & ~3;
  }
  dv.setUint16(28, PAGE_SIZE - indexBytes - 0x28 - heap, true);
  dv.setUint16(30, heap, true);
  return page;
}

/**
 * Build an export.pdb. Each table gets an empty leading page (as rekordbox
 * writes) followed by its data pages, linked in order.
 */
export function buildPdb(tables: TableSpec[]): Uint8Array {
  const pages: Uint8Array[] = [new Uint8Array(PAGE_SIZE)];
  const header = new DataView(pages[0]!.buffer);
  header.setUint32(4, PAGE_SIZE, true);
  header.setUint32(8, tables.length, true);
  let total = 1;
  for (const t of tables) total += 1 + t.pages.length;
  header.setUint32(12, total + 1, true);
  header.setUint32(20, 5, true);
  let nextIndex = 1;
  tables.forEach((t, ti) => {
    const first = nextIndex;
    const all: PageSpec[] = [{ rows: [] }, ...t.pages];
    const last = first + all.length - 1;
    all.forEach((p, pi) => {
      const idx = first + pi;
      const next = pi === all.length - 1 ? total + 5 : idx + 1;
      pages.push(buildPage(idx, t.type, next, p));
    });
    nextIndex = last + 1;
    const o = 28 + ti * 16;
    header.setUint32(o, t.type, true);
    header.setUint32(o + 4, total + 1, true);
    header.setUint32(o + 8, first, true);
    header.setUint32(o + 12, last, true);
  });
  const out = new Uint8Array(pages.length * PAGE_SIZE);
  pages.forEach((p, i) => out.set(p, i * PAGE_SIZE));
  return out;
}

// ---------------------------------------------------------------- ANLZ

function tag(fourcc: string, headerExtra: Uint8Array, body: Uint8Array): Uint8Array {
  const b = new Buf().ascii(fourcc).u32be(12 + headerExtra.length).u32be(12 + headerExtra.length + body.length);
  return b.raw(headerExtra).raw(body).out();
}

export function pqtzTag(beats: { beatInBar: number; tempo: number; timeMs: number }[]): Uint8Array {
  const head = new Buf().u32be(0).u32be(0x80000).u32be(beats.length).out();
  const body = new Buf();
  for (const bt of beats) body.u16be(bt.beatInBar).u16be(bt.tempo).u32be(bt.timeMs);
  return tag('PQTZ', head, body.out());
}

export function ppthTag(path: string): Uint8Array {
  const body = new Buf().u32be(path.length * 2 + 2).utf16be(path).u16be(0).out();
  return tag('PPTH', new Uint8Array(0), body);
}

export interface PcptSpec {
  hotCue: number;
  type: 1 | 2;
  timeMs: number;
  loopTimeMs?: number;
}

export function pcobTag(list: 0 | 1, cues: PcptSpec[]): Uint8Array {
  const head = new Buf().u32be(list).zeros(2).u16be(cues.length).u32be(0xffffffff).out();
  const body = new Buf();
  for (const c of cues) {
    body.ascii('PCPT').u32be(0x1c).u32be(0x38);
    body.u32be(c.hotCue).u32be(1).u32be(0x10000).u16be(0xffff).u16be(0xffff);
    body.u8(c.type).raw([0, 0x03, 0xe8]);
    body.u32be(c.timeMs).u32be(c.loopTimeMs ?? 0xffffffff).zeros(16);
  }
  return tag('PCOB', head, body.out());
}

export interface Pcp2Spec {
  hotCue: number;
  type: 1 | 2;
  timeMs: number;
  loopTimeMs?: number;
  colorId?: number;
  comment?: string;
  colorCode?: number;
  rgb?: [number, number, number];
  loopBeats?: [number, number];
}

export function pco2Tag(list: 0 | 1, cues: Pcp2Spec[]): Uint8Array {
  const head = new Buf().u32be(list).u16be(cues.length).zeros(2).out();
  const body = new Buf();
  for (const c of cues) {
    const comment = c.comment !== undefined ? new Buf().utf16be(c.comment).u16be(0).out() : new Uint8Array(0);
    const trailing = 4 + 4; // color code + rgb, then 4 unknown bytes
    const lenEntry = 44 + comment.length + trailing;
    body.ascii('PCP2').u32be(0x10).u32be(lenEntry);
    body.u32be(c.hotCue).u8(c.type).raw([0, 0x03, 0xe8]);
    body.u32be(c.timeMs).u32be(c.loopTimeMs ?? 0xffffffff);
    body.u8(c.colorId ?? 0).zeros(7);
    body.u16be(c.loopBeats?.[0] ?? 0).u16be(c.loopBeats?.[1] ?? 0);
    body.u32be(comment.length).raw(comment);
    const [r, g, bl] = c.rgb ?? [0, 0, 0];
    body.u8(c.colorCode ?? 0).u8(r).u8(g).u8(bl).zeros(4);
  }
  return tag('PCO2', head, body.out());
}

/** A tag the reader must skip (stands in for waveform data). */
export function opaqueTag(fourcc: string, size: number): Uint8Array {
  return tag(fourcc, new Buf().u32be(size).u32be(0x10000).out(), new Uint8Array(size).fill(0x5a));
}

export function buildAnlz(tags: Uint8Array[]): Uint8Array {
  const lenHeader = 0x1c;
  let len = lenHeader;
  for (const t of tags) len += t.length;
  const b = new Buf().ascii('PMAI').u32be(lenHeader).u32be(len).u32be(1).u32be(0x10000).u32be(0x10000).u32be(0);
  for (const t of tags) b.raw(t);
  return b.out();
}
