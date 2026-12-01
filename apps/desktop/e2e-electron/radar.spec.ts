import { test, expect } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

test('Radar: suggests follow-ups for the playing track, with reasons', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 5) }); // 120,124,128,100,90 BPM
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(5);
    // wait for background analysis to give every track a BPM
    await expect
      .poll(async () => (await page.evaluate(() => window.dj.libraryQuery({}))).filter((t) => t.bpm > 0).length, { timeout: 60_000 })
      .toBe(5);
    const seed = await page.evaluate(async () => (await window.dj.libraryQuery({ search: 'click-124' }))[0]!.id);
    await mcp('deck', { deck: 1, op: 'load', trackId: seed });
    await mcp('deck', { deck: 1, op: 'play' });
    await page.locator('.pl-item', { hasText: 'Radar' }).click();
    await expect(page.locator('.library-count', { hasText: 'Radar: what to play after' })).toBeVisible();
    const titles = await page.locator('.library-table tbody tr td:nth-child(3)').allInnerTexts();
    expect(titles[0]).toMatch(/click-(120|128)/); // nearest tempos first
    expect(titles).not.toContain('click-124'); // never the seed
    await page.screenshot({ path: 'test-results/radar.png' });
  } finally {
    await close();
  }
});
