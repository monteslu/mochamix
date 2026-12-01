import { test, expect } from '@playwright/test';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp } from './app.js';

test('a stems-only collection imports: a .stem.mp4 with no original becomes a playable track, and survives a rescan', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const dir = join(profile, 'stems-only');
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(process.cwd(), 'dist-renderer', 'demo-songs', '60tigres-garage.stem.mp4'), join(dir, 'garage.stem.mp4'));
    await mcp('library', { op: 'addFolder', path: dir });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 60_000 }).toBe(1);
    const t = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]!);
    expect(t.title).not.toMatch(/\.stem$/);
    await mcp('deck', { deck: 1, op: 'load', trackId: t.id });
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __dj: { bus: { get: (g: string, k: string) => number } } }).__dj.bus.get('[Channel1]', 'track_samples')), { timeout: 30_000 })
      .toBeGreaterThan(0);
    // a rescan keeps it (same id: cues and history survive)
    await mcp('library', { op: 'addFolder', path: dir });
    await page.waitForTimeout(2000);
    const again = await page.evaluate(() => window.dj.libraryQuery({}));
    expect(again.map((x) => x.id)).toEqual([t.id]);
  } finally {
    await close();
  }
});
