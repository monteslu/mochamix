import { describe, it, expect } from 'vitest';
import { parseLrc, looksLikeLrc, lineAt } from './lyrics.js';

describe('LRC', () => {
  it('parses lines, repeated timestamps, offset and enhanced word times', () => {
    const lrc = `[ar:Someone]
[offset:+500]
[00:12.00]First line
[00:15.50][01:15.50]Chorus line
[00:20.00]<00:20.00>Word <00:20.40>by <00:20.80>word
[00:24.00]`;
    const l = parseLrc(lrc);
    expect(l.map((x) => [x.t, x.text])).toEqual([
      [11.5, 'First line'],
      [15, 'Chorus line'],
      [19.5, 'Word by word'],
      [23.5, ''],
      [75, 'Chorus line'],
    ]);
    expect(l[2]!.words).toEqual([
      { t: 19.5, text: 'Word' },
      { t: 19.9, text: 'by' },
      { t: 20.3, text: 'word' },
    ]);
  });
  it('detects LRC in plain text and finds the current line', () => {
    expect(looksLikeLrc('[00:01.00]hi')).toBe(true);
    expect(looksLikeLrc('just words')).toBe(false);
    const l = parseLrc('[00:01]a\n[00:05]b\n[00:09]c');
    expect(lineAt(l, 0.5)).toBe(-1);
    expect(lineAt(l, 5)).toBe(1);
    expect(lineAt(l, 100)).toBe(2);
  });
});
