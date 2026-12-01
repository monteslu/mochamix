import { describe, it, expect } from 'vitest';
import { patchToTags } from './tag-writer.js';

describe('tag write-back mapping', () => {
  it('maps edited fields to ffmpeg metadata keys; rating/color stay library-only', () => {
    expect(patchToTags({ title: 'A', year: '1999', comment: null, rating: 5, color: 0xff0000 })).toEqual({
      title: 'A',
      date: '1999',
      comment: '',
    });
  });
});
