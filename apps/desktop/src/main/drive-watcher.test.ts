import { describe, it, expect } from 'vitest';
import { classifyDrive } from './drive-watcher.js';

describe('classifyDrive', () => {
  const fs = (paths: string[]) => (p: string) => paths.some((x) => p.replace(/\\/g, '/').endsWith(x));
  it('recognizes a rekordbox CDJ export', () => {
    expect(classifyDrive('/media/dj/STICK', fs(['/PIONEER/rekordbox/export.pdb']))).toEqual(['rekordbox']);
  });
  it('recognizes Serato and Engine DJ libraries, several on one drive', () => {
    expect(classifyDrive('/Volumes/GIG', fs(['/_Serato_', '/Engine Library']))).toEqual(['serato', 'engine']);
  });
  it('a plain drive is not a DJ drive', () => {
    expect(classifyDrive('/media/dj/PHOTOS', fs([]))).toEqual([]);
  });
  it('a PIONEER folder without export.pdb is not a rekordbox export', () => {
    expect(classifyDrive('/media/dj/X', fs(['/PIONEER']))).toEqual([]);
  });
});
