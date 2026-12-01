import { describe, it, expect } from 'vitest';
import { formatKey, parseAnyKey, camelotToKey } from './camelot.js';

describe('key notations', () => {
  const am = camelotToKey('8A');
  const c = camelotToKey('8B');
  const fsm = camelotToKey('11A'); // F# minor

  it('formats Camelot / Open Key / musical', () => {
    expect(formatKey(am, 'camelot')).toBe('8A');
    expect(formatKey(am, 'openkey')).toBe('1m');
    expect(formatKey(c, 'openkey')).toBe('1d');
    expect(formatKey(am, 'musical')).toBe('Am');
    expect(formatKey(c, 'musical')).toBe('C');
    expect(formatKey(fsm, 'musical')).toBe('F♯m');
    expect(formatKey(0, 'musical')).toBe('');
  });

  it('parses any notation back to the same key', () => {
    for (let k = 1; k <= 24; k++) {
      for (const n of ['camelot', 'openkey', 'musical'] as const) {
        expect(parseAnyKey(formatKey(k, n))).toBe(k);
      }
    }
    expect(parseAnyKey('C#m')).toBe(parseAnyKey('D♭m'));
    expect(parseAnyKey('A minor')).toBe(am);
    expect(parseAnyKey('nope')).toBe(0);
  });
});
