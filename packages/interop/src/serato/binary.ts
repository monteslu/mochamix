/**
 * Byte-level helpers shared by the Serato modules: big-endian ints, UTF-16BE
 * strings, the tag/length/value container used by crates and "database V2",
 * and Serato's quirky base64 (newline every 72 chars, padding dropped).
 */

export function readU32(b: Uint8Array, off: number): number {
  return ((b[off]! << 24) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!) >>> 0;
}

export function writeU32(b: Uint8Array, off: number, v: number): void {
  b[off] = (v >>> 24) & 0xff;
  b[off + 1] = (v >>> 16) & 0xff;
  b[off + 2] = (v >>> 8) & 0xff;
  b[off + 3] = v & 0xff;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function decodeUtf16be(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i]! << 8) | b[i + 1]!);
  return s;
}

export function encodeUtf16be(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[i * 2] = c >> 8;
    out[i * 2 + 1] = c & 0xff;
  }
  return out;
}

export const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
export const asciiOf = (b: Uint8Array): string => String.fromCharCode(...b);

export interface SeratoField {
  /** Four-character tag, e.g. "otrk". */
  tag: string;
  data: Uint8Array;
}

/** Split a tag(4) + u32 BE length + data stream into fields. Stops at a truncated field. */
export function readFields(b: Uint8Array): SeratoField[] {
  const out: SeratoField[] = [];
  let off = 0;
  while (off + 8 <= b.length) {
    const tag = asciiOf(b.subarray(off, off + 4));
    const len = readU32(b, off + 4);
    const start = off + 8;
    if (start + len > b.length) break;
    out.push({ tag, data: b.subarray(start, start + len) });
    off = start + len;
  }
  return out;
}

export function field(tag: string, data: Uint8Array): Uint8Array {
  if (tag.length !== 4) throw new Error(`Serato tag must be 4 chars: ${tag}`);
  const out = new Uint8Array(8 + data.length);
  out.set(ascii(tag), 0);
  writeU32(out, 4, data.length);
  out.set(data, 8);
  return out;
}

export const textField = (tag: string, s: string): Uint8Array => field(tag, encodeUtf16be(s));

// ---------------------------------------------------------------------------
// Base64

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INV = new Int16Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_INV[B64.charCodeAt(i)] = i;

/** Lenient base64 decode: ignores whitespace, NULs and '=', tolerates missing padding. */
export function base64Decode(text: string | Uint8Array): Uint8Array {
  const vals: number[] = [];
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = typeof text === 'string' ? text.charCodeAt(i) : text[i]!;
    const v = c < 128 ? B64_INV[c]! : -1;
    if (v >= 0) vals.push(v);
  }
  const out = new Uint8Array(Math.floor((vals.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < vals.length; i += 4) {
    const a = vals[i]!;
    const b = vals[i + 1];
    const c = vals[i + 2];
    const d = vals[i + 3];
    if (b === undefined) break;
    out[o++] = (a << 2) | (b >> 4);
    if (c === undefined) break;
    out[o++] = ((b & 15) << 4) | (c >> 2);
    if (d === undefined) break;
    out[o++] = ((c & 3) << 6) | d;
  }
  return out.subarray(0, o);
}

function base64Plain(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 3) {
    const x = b[i]!;
    const y = b[i + 1];
    const z = b[i + 2];
    s += B64[x >> 2];
    s += B64[((x & 3) << 4) | ((y ?? 0) >> 4)];
    if (y !== undefined) s += B64[((y & 15) << 2) | ((z ?? 0) >> 6)];
    if (z !== undefined) s += B64[z & 63];
  }
  return s;
}

/**
 * Serato's base64: blocks of 54 input bytes become 72-char lines joined with
 * "\n", no '=' padding. With chopPadding, a final partial block also loses
 * its last character (Serato's behavior for Markers2; harmless because the
 * lost bits belong to the trailing NUL terminator).
 */
export function seratoBase64Encode(b: Uint8Array, chopPadding: boolean): string {
  const lines: string[] = [];
  for (let off = 0; off < b.length; off += 54) {
    const block = b.subarray(off, off + 54);
    let enc = base64Plain(block);
    if (chopPadding && block.length % 3) enc = enc.slice(0, -1);
    lines.push(enc);
  }
  return lines.join('\n');
}
