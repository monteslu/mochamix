/**
 * Guess a library/playlist file's format from its name and leading bytes.
 * Content sniffing wins over the extension when both are available.
 */

export type InteropFormat =
  | 'rekordbox-xml'
  | 'traktor-nml'
  | 'itunes-xml'
  | 'virtualdj-xml'
  | 'serato-crate'
  | 'serato-database'
  | 'm3u'
  | 'csv'
  | 'mochamix-library'
  | 'unknown';

function headText(first: Uint8Array | string | undefined): string {
  if (first === undefined) return '';
  if (typeof first === 'string') return first.slice(0, 4096);
  const b = first.subarray(0, 4096);
  // UTF-16 XML (with BOM) is rare but possible; otherwise treat as UTF-8/Latin-1.
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  return new TextDecoder('utf-8', { fatal: false }).decode(b);
}

function sniffSerato(first: Uint8Array | string | undefined): InteropFormat | undefined {
  if (!(first instanceof Uint8Array) || first.length < 12) return undefined;
  if (String.fromCharCode(...first.subarray(0, 4)) !== 'vrsn') return undefined;
  let s = '';
  for (let i = 8; i + 1 < Math.min(first.length, 120); i += 2)
    s += String.fromCharCode((first[i]! << 8) | first[i + 1]!);
  if (/Database/i.test(s)) return 'serato-database';
  return 'serato-crate';
}

export function detectFormat(filename: string, firstBytes?: Uint8Array | string): InteropFormat {
  const serato = sniffSerato(firstBytes);
  if (serato) return serato;
  const head = headText(firstBytes);
  if (head) {
    if (head.includes('<VirtualDJ_Database')) return 'virtualdj-xml';
    if (/<DJ_PLAYLISTS[\s>]/.test(head)) return 'rekordbox-xml';
    if (/<NML[\s>]/.test(head)) return 'traktor-nml';
    if (/<plist[\s>]/.test(head) || /<!DOCTYPE plist/i.test(head)) return 'itunes-xml';
    if (/^\uFEFF?#EXTM3U/.test(head)) return 'm3u';
    if (/^\uFEFF?\s*\{[\s\S]*"format"\s*:\s*"mochamix-library"/.test(head)) return 'mochamix-library';
  }
  const name = filename.replace(/^.*[\\/]/, '').toLowerCase();
  if (name.endsWith('.nml')) return 'traktor-nml';
  if (name.endsWith('.crate')) return 'serato-crate';
  if (name === 'database v2') return 'serato-database';
  if (name.endsWith('.m3u') || name.endsWith('.m3u8')) return 'm3u';
  if (name.endsWith('.csv')) return 'csv';
  if (name.endsWith('.xml')) {
    if (/itunes|music library|library\.xml/.test(name)) return 'itunes-xml';
    if (head === '') return 'rekordbox-xml';
  }
  return 'unknown';
}
