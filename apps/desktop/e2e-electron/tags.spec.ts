import { test, expect } from '@playwright/test';
import { parseFile } from 'music-metadata';
import { statSync } from 'node:fs';
import { launchApp, makeMusicFolder } from './app.js';

test('tag write-back: a title edit is written into the WAV file itself, audio size unchanged', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 1) });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(1);
    const t = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]!);
    const sizeBefore = statSync(t.location).size;
    await page.evaluate(() => window.dj.settingsSet('writeTags', '1'));
    // edit via the Track Info dialog
    await page.locator('.library-table tbody tr').first().click({ button: 'right' });
    // dispatch directly: moving the pointer down the menu would open the 'Load to Sampler' submenu over it
    await page.locator('.ctx-item', { hasText: 'Info / edit tags' }).dispatchEvent('click');
    const title = page.locator('.track-info-input').first();
    await title.fill('Written By MochaMix');
    await page.locator('.track-info-footer .primary').click();
    await expect
      .poll(async () => (await parseFile(t.location)).common.title, { timeout: 60_000 })
      .toBe('Written By MochaMix');
    const sizeAfter = statSync(t.location).size;
    expect(Math.abs(sizeAfter - sizeBefore)).toBeLessThan(4096); // tags only, audio copied
  } finally {
    await close();
  }
});
