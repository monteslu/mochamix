import { test } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

// Not an assertion test: a screenshot of the main screen with a track loaded, for eyeballing.
test('screenshot: main screen', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    await page.waitForTimeout(1500);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]?.id);
    if (id) await mcp('deck', { deck: 1, op: 'load', trackId: id });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: 'test-results/main.png' });
  } finally {
    await close();
  }
});
