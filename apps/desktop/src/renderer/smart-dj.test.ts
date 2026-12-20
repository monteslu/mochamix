import { it, expect } from 'vitest';
import { handoff, localBar, vocalOverlap, pickTrack, type Candidate } from './smart-dj.js';
import { browserLibrary } from './browser-library.js';
import type { LibTrack } from '../shared/ipc.js';
const tracks: Candidate[] = [100, 96, 104, 100].map((bpm, id) => ({
  id,
  bpm,
  key: '8A',
  rating: 0,
  artist: 'a' + id,
  genre: 'dance',
  title: 'track',
  filename: 'a',
  stemPath: null,
}));
it('steers tempo and never automatically repeats a heard song', () => {
  const pick = (e: 'ease' | 'steady' | 'build', heard: number[] = []) =>
    pickTrack(tracks, 0, new Set(heard), e, null, new Map())?.track.id;
  expect([pick('ease'), pick('steady'), pick('build')]).toEqual([1, 3, 2]);
  expect(pick('build', [2])).toBe(3);
  expect(pick('build', [1, 2, 3])).toBeUndefined();
});
it('measures local tempo and ignores corrupt or out of bounds bars', () => {
  const bars = new Int32Array([0, 2000, 2020]);
  expect(localBar(bars, 1000, 1000, 120)).toEqual({ bpm: 120, remaining: 1 });
  expect(localBar(bars, 2010, 1000, 120)).toBeNull();
  expect(localBar(bars, 2050, 1000, 120)).toBeNull();
});
it('hands off vocals only for overlapping windows', () => {
  const audio = (at: number) => ({
    sampleRate: 1000,
    frames: 1000,
    mix: [new Float32Array(1000).fill(1)],
    title: '',
    stems: [[], [], [], [new Float32Array(1000).fill(1, at, at + 250)]],
  });
  expect(vocalOverlap(audio(0), audio(250), 0, 0, 1)).toBe(false);
  expect(vocalOverlap(audio(0), audio(250), 0, 0.25, 1)).toBe(true);
  expect(handoff(0.5)).toMatchObject({ voiceIn: 0, voiceOut: 0 });
  expect(handoff(0.5).bassOut).toBeCloseTo(0.5);
});
it('shares ranking with the web library and keeps playlists ordered and crates unique', async () => {
  const api = browserLibrary(new Map(tracks.map((t) => [t.id, t as LibTrack])));
  const list = await api.libraryCreatePlaylist('party');
  const crate = await api.libraryCreateCrate('box');
  for (const id of [1, 2, 1]) {
    await api.libraryAddToPlaylist(list, id);
    await api.libraryAddToCrate(crate, id);
  }
  expect((await api.libraryPlaylistTracks(list)).map((t) => t.id)).toEqual([1, 2, 1]);
  expect(await api.libraryCrateTracks(crate)).toHaveLength(2);
  expect(await api.librarySuggest(1, 2)).toHaveLength(2);
});
