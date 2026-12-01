import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp, writeClickWav } from './app.js';

test('lyrics: a .lrc next to the track shows on the deck in time, and ly: finds the track', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const dir = join(profile, 'songs');
    mkdirSync(dir, { recursive: true });
    writeClickWav(join(dir, 'sing.wav'), 30, 120);
    writeClickWav(join(dir, 'instrumental.wav'), 30, 124);
    writeFileSync(join(dir, 'sing.lrc'), '[00:00.50]hello neon city\n[00:03.00]<00:03.00>we <00:03.50>dance <00:04.00>tonight\n[00:06.00]\n');
    await mcp('library', { op: 'addFolder', path: dir });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(2);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({})).find((t) => t.title === 'sing')!.id);
    await mcp('deck', { deck: 1, op: 'load', trackId: id });
    const strip = page.locator('.deck').first().locator('.lyric-strip');
    await expect(strip).toBeVisible({ timeout: 10_000 });
    await expect(strip.locator('.lyric-next')).toHaveText('hello neon city'); // before the first line
    await mcp('deck', { deck: 1, op: 'play' });
    await expect(strip.locator('.lyric-now')).toHaveText('hello neon city', { timeout: 3000 });
    await expect(strip.locator('.lyric-now')).toContainText('dance', { timeout: 5000 });
    await expect(strip.locator('.lyric-now .sung')).toHaveCount(3, { timeout: 3000 }); // word by word
    await page.screenshot({ path: 'test-results/lyrics.png' });

    // a track without lyrics offers transcription instead
    const other = await page.evaluate(async () => (await window.dj.libraryQuery({})).find((t) => t.title === 'instrumental')!.id);
    await mcp('deck', { deck: 2, op: 'load', trackId: other });
    await expect(page.locator('.deck').nth(1).locator('.lyric-none button')).toHaveText(/transcribe lyrics/, { timeout: 5000 });

    // searchable by lyrics
    const hits = await page.evaluate(() => window.dj.libraryQuery({ search: 'ly:neon' }));
    expect(hits.map((t) => t.title)).toEqual(['sing']);
  } finally {
    await close();
  }
});
