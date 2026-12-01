/**
 * Musical key helpers. The neutral model keeps key strings exactly as given;
 * these helpers only exist for formats that also carry a numeric key
 * (Traktor MUSICAL_KEY VALUE: 0..11 = C..B major, 12..23 = Cm..Bm).
 */

const SHARP_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR_NAMES = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];
const LETTER_PITCH: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export interface ParsedKey {
  /** Pitch class of the tonic, 0 = C. */
  pitch: number;
  minor: boolean;
}

const mod12 = (n: number) => ((n % 12) + 12) % 12;

/** Parse standard ("F#m", "Bb", "A minor"), Camelot ("8A") or Open Key ("1m") notation. */
export function parseKey(input: string | undefined): ParsedKey | undefined {
  if (!input) return undefined;
  const s = input.trim();
  let m = /^(\d{1,2})\s*([AB])$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (n < 1 || n > 12) return undefined;
    const minor = m[2]!.toUpperCase() === 'A';
    return { pitch: mod12((minor ? 9 : 0) + (n - 8) * 7), minor };
  }
  m = /^(\d{1,2})\s*([dm])$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (n < 1 || n > 12) return undefined;
    const camelot = ((n + 6) % 12) + 1;
    const minor = m[2]!.toLowerCase() === 'm';
    return { pitch: mod12((minor ? 9 : 0) + (camelot - 8) * 7), minor };
  }
  m = /^([A-Ga-g])\s*([#♯b♭]?)\s*(m|min|minor|maj|major)?$/.exec(s);
  if (m) {
    let pitch = LETTER_PITCH[m[1]!.toUpperCase()]!;
    if (m[2] === '#' || m[2] === '♯') pitch++;
    else if (m[2] === 'b' || m[2] === '♭') pitch--;
    const q = (m[3] ?? '').toLowerCase();
    return { pitch: mod12(pitch), minor: q === 'm' || q === 'min' || q === 'minor' };
  }
  return undefined;
}

/** Traktor MUSICAL_KEY VALUE for a key string, or undefined if unrecognized. */
export function keyToTraktorValue(key: string | undefined): number | undefined {
  const k = parseKey(key);
  return k ? k.pitch + (k.minor ? 12 : 0) : undefined;
}

/** Standard notation for a Traktor MUSICAL_KEY VALUE. */
export function traktorValueToKey(value: number): string | undefined {
  if (!Number.isInteger(value) || value < 0 || value > 23) return undefined;
  return value < 12 ? SHARP_NAMES[value] : MINOR_NAMES[value - 12];
}

/** Camelot notation ("8A") for a key string. */
export function keyToCamelot(key: string | undefined): string | undefined {
  const k = parseKey(key);
  if (!k) return undefined;
  // Major: C=8B and each fifth up adds one. Minor: A=8A.
  const base = k.minor ? 9 : 0;
  // Solve base + (n-8)*7 = pitch (mod 12); 7 is its own inverse mod 12.
  const n = mod12((k.pitch - base) * 7) + 8;
  return `${((n - 1) % 12) + 1}${k.minor ? 'A' : 'B'}`;
}
