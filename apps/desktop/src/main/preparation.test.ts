import { expect, it, vi } from 'vitest';
import { LibraryDb } from '@dj/db';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as embedded from './embedded.js';
import { Preparation } from './preparation.js';

it('handles explicit seconds and bar-only cues, refuses malformed or unsupported grids', () => {
  const data = {
    version: 1,
    grid: { bpm: 120, firstDownbeat: 0.1, beatsPerBar: 4, constant: true },
    cues: [
      { name: 'a', bar: 2 },
      { name: 'b', bar: 4, sec: 5 },
    ],
  };
  expect(embedded.parseGrid(data, 9).cues.map((c) => c.sec)).toEqual([2.1, 5]);
  for (const patch of [
    { version: 2 },
    { timeBase: 'samples' },
    { grid: { ...data.grid, constant: false } },
    { cues: [{ name: 'a' }] },
  ]) {
    expect(() => embedded.parseGrid({ ...data, ...patch }, 9)).toThrow();
  }
  expect(() => embedded.parseGrid(data, 4)).toThrow();
});

it('uses Loukai relative word times, hides disabled lines and preserves corrected text', () => {
  const lines = embedded.parseKara({
    lines: [
      { start: 3, text: 'Corrected words here', words: { timings: [[0, 1]] } },
      {
        start: 1,
        text: 'One two',
        words: {
          timings: [
            [0, 0.4],
            [0.5, 1],
          ],
        },
      },
      { start: 2, text: 'Mute', disabled: true },
      null,
    ],
  });
  expect(lines.map((l) => l.text)).toEqual(['One two', 'Corrected words here']);
  expect(lines[0]?.words?.[1]?.t).toBe(1.5);
  expect(lines[1]?.words).toBeUndefined();
});

it.each([44100, 48000])(
  'keeps locks, user cues and edits at %i Hz, refuses stale tokens',
  async (rate) => {
    const db = new LibraryDb(':memory:');
    const id = db.upsertTrack({ location: '/test.stem.mp4' });
    const spy = vi.spyOn(embedded, 'inspect').mockResolvedValue({
      grid: {
        bpm: 120,
        firstDownbeat: 0.1,
        cues: [
          { name: 'intro', sec: 0.1 },
          { name: 'drop', sec: 2.1 },
        ],
      },
      sources: [],
      warnings: [],
    });
    try {
      const prep = new Preparation(db);
      const before = await prep.run(id, rate, { op: 'preview' });
      expect(db.getSetting('preparation:' + id)).toBeNull();
      db.setAnalysis(id, { bpm: 123, bpmLocked: 1, firstBeatFrame: 32 });
      db.setCues(id, [{ type: 1, hotcue: 0, position: 99, label: 'Mine', color: 3, length: 0 }]);
      await expect(prep.run(id, rate, { op: 'apply', token: before.token })).rejects.toThrow(
        /Preview/,
      );
      const p = await prep.run(id, rate, { op: 'preview' });
      expect(p.add.map((c) => c.slot)).toEqual([2, 3]);
      const applied = await prep.run(id, rate, { op: 'apply', token: p.token });
      expect(applied.add).toHaveLength(0);
      expect(db.getTrack(id)).toMatchObject({ bpm: 123, firstBeatFrame: 32 });
      expect(db.getCues(id)[2]?.position).toBe(Math.round(2.1 * rate));
      db.raw.prepare("UPDATE cues SET label='edited' WHERE hotcue=1").run();
      const changed = await prep.run(id, rate, { op: 'preview' });
      expect(changed.canUndo).toBe(false);
      await expect(prep.run(id, rate, { op: 'undo', token: changed.token })).rejects.toThrow(
        /edits/,
      );
      expect(db.getCues(id)[0]?.label).toBe('Mine');
    } finally {
      spy.mockRestore();
      db.close();
    }
  },
);

it('invalidates misses and modified sidecars while respecting an explicit selection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-check-'));
  const db = new LibraryDb(':memory:');
  try {
    const id = db.upsertTrack({ location: join(dir, 'track.stem.mp4') });
    const prep = new Preparation(db);
    expect(await prep.lyrics(id)).toBeNull();
    await writeFile(join(dir, 'track.lrc'), '[00:01]Line');
    expect((await prep.lyrics(id))?.lines[0]?.text).toBe('Line');
    await writeFile(join(dir, 'track.lrc'), '[00:01]Replacement');
    expect((await prep.lyrics(id))?.lines[0]?.text).toBe('Replacement');
    prep.setLyrics(id, { source: 'kara', lines: [{ text: 'Mine', t: 2 }] });
    expect((await prep.lyrics(id))?.lines[0]?.text).toBe('Mine');
    prep.setLyrics(id, null);
    expect((await prep.lyrics(id))?.lines[0]?.text).toBe('Replacement');
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('still finds an original sidecar when a generated stem is linked elsewhere', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linked-lyrics-'));
  const db = new LibraryDb(':memory:');
  try {
    const id = db.upsertTrack({ location: join(dir, 'song.mp3') });
    db.setStems(id, { stemPath: join(dir, 'moved.stem.mp4') });
    const prep = new Preparation(db);
    expect(await prep.lyrics(id)).toBeNull();
    await writeFile(join(dir, 'song.lrc'), '[00:01]Original wording');
    expect((await prep.lyrics(id))?.lines[0]?.text).toBe('Original wording');
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
