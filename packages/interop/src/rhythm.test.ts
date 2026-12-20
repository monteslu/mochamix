import { it, expect } from 'vitest';
import { rhythmDb } from './rhythm.js';
it('reads local Rhythmbox songs and omits online stations', () => {
  const lib = rhythmDb(
    '<rhythmdb><entry type="song"><title>Band</title><location>file:///Music/Beat%201.wav</location></entry><entry type="iradio"><location>https://example.com</location></entry></rhythmdb>',
  );
  expect(lib.tracks.map((t) => t.location)).toEqual(['/Music/Beat 1.wav']);
});
