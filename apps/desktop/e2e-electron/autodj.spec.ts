import { test, expect, type Page } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

type Bus = { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };
const bus = (page: Page, g: string, k: string) =>
  page.evaluate(([g, k]) => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get(g!, k!), [g, k]);

test('Auto DJ: plays the queue and transitions to the next track on deck 2', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    await page.locator('.pl-item', { hasText: 'Auto DJ' }).click();
    // queue all three via the row menu
    for (let i = 0; i < 3; i++) {
      await page.locator('.pl-item', { hasText: 'All Tracks' }).click();
      await page.locator('.library-table tbody tr').nth(i).click({ button: 'right' });
      await page.locator('.ctx-item', { hasText: 'Add to Auto DJ' }).dispatchEvent('click');
    }
    await page.locator('.pl-item', { hasText: 'Auto DJ' }).click();
    await expect(page.locator('.library-table tbody tr')).toHaveCount(3);
    await page.evaluate(() => {
      const b = (window as unknown as { __dj: { bus: Bus } }).__dj.bus;
      b.set('[AutoDJ]', 'transition_time', 2);
    });
    await page.locator('.autodj-bar button', { hasText: 'start Auto DJ' }).click();
    await expect.poll(() => bus(page, '[Channel1]', 'play'), { timeout: 20_000 }).toBe(1);
    await expect(page.locator('.library-table tbody tr')).toHaveCount(2); // first track left the queue
    await page.locator('.autodj-bar button', { hasText: 'fade now' }).click();
    await expect.poll(() => bus(page, '[Channel2]', 'play'), { timeout: 20_000 }).toBe(1);
    await expect.poll(() => bus(page, '[Channel1]', 'play'), { timeout: 20_000 }).toBe(0);
    expect(await bus(page, '[Master]', 'crossfader')).toBeCloseTo(1, 1);
    await page.screenshot({ path: 'test-results/autodj.png' });
  } finally {
    await close();
  }
});
