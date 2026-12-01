import { describe, it, expect } from 'vitest';
import { LibraryDb } from './library-db.js';
import { keyScore, tempoScore } from './suggest.js';

describe('Radar scoring', () => {
  it('harmonic key fit', () => {
    expect(keyScore('8A', '8A')).toBe(1);
    expect(keyScore('8A', '9A')).toBe(0.9);
    expect(keyScore('12A', '1A')).toBe(0.9); // wraps
    expect(keyScore('8A', '8B')).toBe(0.85);
    expect(keyScore('8A', '3B')).toBe(0);
  });
  it('tempo fit, half/double aware', () => {
    expect(tempoScore(124, 125)).toBe(1);
    expect(tempoScore(87, 174)).toBe(1);
    expect(tempoScore(124, 150)).toBe(0);
    expect(tempoScore(124, 130)).toBeGreaterThan(0.3);
  });
  it('ranks history + key + tempo; drops clashes', () => {
    const db = new LibraryDb(':memory:');
    const add = (title: string, bpm: number, key: string, genre = 'House') => {
      const id = db.upsertTrack({ location: `/m/${title}.mp3`, title, genre } as never);
      db.setAnalysis(id, { bpm, key });
      return id;
    };
    const seed = add('seed', 124, '8A');
    const goodKey = add('goodkey', 124, '9A');
    const clash = add('clash', 150, '3B');
    const usual = add('usual', 126, '10A');
    const s1 = db.startHistorySession('s1');
    db.logHistory(s1, seed);
    db.logHistory(s1, usual);
    const s2 = db.startHistorySession('s2');
    db.logHistory(s2, seed);
    db.logHistory(s2, usual);
    const ranked = db.suggestNext(seed).map((s) => s.track.id);
    expect(ranked).not.toContain(clash);
    expect(ranked).not.toContain(seed);
    expect(ranked).toContain(goodKey);
    expect(db.suggestNext(seed)[0]!.why.join(' ')).toMatch(/played after it|key/);
    expect(db.playedAfter(seed).get(usual)).toBe(2);
  });
});

import { planSet } from './suggest.js';
describe('set planner', () => {
  it('starts slow, chains compatible keys, rises in tempo, respects length', () => {
    const db = new LibraryDb(':memory:');
    const add = (title: string, bpm: number, key: string) => {
      const id = db.upsertTrack({ location: `/m/${title}.mp3`, title, duration: 300 } as never);
      db.setAnalysis(id, { bpm, key });
    };
    add('a', 122, '8A');
    add('b', 124, '9A');
    add('c', 126, '10A');
    add('d', 120, '7A');
    add('e', 128, '10A');
    const set = planSet(db.queryTracks(), (id) => db.playedAfter(id), { maxMinutes: 21 });
    expect(set[0]!.title).toBe('d'); // slowest first
    expect(set.length).toBe(5); // 4 x 5 min = 20 < 21, so a 5th track is added
    for (let i = 1; i < set.length; i++) expect(set[i]!.bpm).toBeGreaterThanOrEqual(set[i - 1]!.bpm - 0.01);
    expect(planSet(db.queryTracks(), (id) => db.playedAfter(id), { maxTracks: 2 })).toHaveLength(2);
  });
});
