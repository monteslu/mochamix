/**
 * Bounds-checked byte readers shared by the export.pdb (little-endian) and
 * ANLZ (big-endian) parsers. Every read past the end of the buffer throws a
 * TruncatedDataError naming what was being read, instead of returning
 * undefined/NaN and silently producing garbage.
 */

export class TruncatedDataError extends Error {
  constructor(what: string, offset: number, need: number, size: number) {
    super(`${what}: needs ${need} byte(s) at offset ${offset}, but the data is only ${size} bytes (truncated or corrupt file)`);
    this.name = 'TruncatedDataError';
  }
}

export class ByteReader {
  readonly view: DataView;
  readonly length: number;

  constructor(
    readonly bytes: Uint8Array,
    /** Label used in error messages, e.g. "export.pdb". */
    readonly label: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.length = bytes.byteLength;
  }

  check(offset: number, need: number, what: string): void {
    if (offset < 0 || need < 0 || offset + need > this.length) {
      throw new TruncatedDataError(`${this.label}: ${what}`, offset, need, this.length);
    }
  }

  has(offset: number, need: number): boolean {
    return offset >= 0 && need >= 0 && offset + need <= this.length;
  }

  u8(offset: number, what = 'u8'): number {
    this.check(offset, 1, what);
    return this.view.getUint8(offset);
  }

  u16le(offset: number, what = 'u16'): number {
    this.check(offset, 2, what);
    return this.view.getUint16(offset, true);
  }

  u32le(offset: number, what = 'u32'): number {
    this.check(offset, 4, what);
    return this.view.getUint32(offset, true);
  }

  u16be(offset: number, what = 'u16'): number {
    this.check(offset, 2, what);
    return this.view.getUint16(offset, false);
  }

  u32be(offset: number, what = 'u32'): number {
    this.check(offset, 4, what);
    return this.view.getUint32(offset, false);
  }

  slice(offset: number, length: number, what = 'bytes'): Uint8Array {
    this.check(offset, length, what);
    return this.bytes.subarray(offset, offset + length);
  }

  ascii(offset: number, length: number, what = 'ascii'): string {
    const b = this.slice(offset, length, what);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
    return s;
  }
}

/** UTF-16 code units to a string, dropping NULs (rekordbox pads with them). */
export function decodeUtf16(b: Uint8Array, littleEndian: boolean): string {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) {
    const c = littleEndian ? b[i]! | (b[i + 1]! << 8) : (b[i]! << 8) | b[i + 1]!;
    if (c !== 0) s += String.fromCharCode(c);
  }
  return s;
}

/** Latin-1 style byte decoding for the "ASCII" DeviceSQL strings, dropping NULs. */
export function decodeAscii(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) s += String.fromCharCode(b[i]!);
  return s;
}
