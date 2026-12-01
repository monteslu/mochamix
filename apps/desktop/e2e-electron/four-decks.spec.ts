import { test, expect } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

test('4-deck layout: 4 decks, 4 strips, 4 lanes; deck 3 plays through the master', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await page.evaluate(() => localStorage.setItem('dj-deck-count', '4'));
    await page.reload();
    await page.waitForSelector('.library');
    await expect(page.locator('.deck')).toHaveCount(4);
    await expect(page.locator('.deck.compact')).toHaveCount(2);
    await expect(page.locator('.wf-lane')).toHaveCount(4);
    expect(await page.evaluate(() => (window as unknown as { __dj: { bus: { get: (g: string, k: string) => number } } }).__dj.bus.get('[App]', 'num_decks'))).toBe(4);

    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]!.id);
    const r = await mcp('deck', { deck: 3, op: 'load', trackId: id });
    expect(r.error).toBeUndefined();
    await mcp('deck', { deck: 3, op: 'play' });
    await expect
      .poll(
        () => page.evaluate(() => (window as unknown as { __dj: { bus: { get: (g: string, k: string) => number } } }).__dj.bus.get('[Master]', 'vu_meter')),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0.005);
    await page.screenshot({ path: 'test-results/four-decks.png' });
    await page.evaluate(() => localStorage.setItem('dj-deck-count', '2'));
  } finally {
    await close();
  }
});
