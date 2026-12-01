import { test, expect, type Page } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

type Bus = { get: (g: string, k: string) => number };
const get = (page: Page, g: string, k: string) =>
  page.evaluate(([g, k]) => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get(g!, k!), [g, k]);
const deck1 = (page: Page) => page.locator('.deck').first();

test('pads: roll (hold/release), sampler grab + fire, pad FX hold, seek via playposition', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({ sortColumn: 'title' }))[0]!.id);
    await mcp('deck', { deck: 1, op: 'load', trackId: id });
    await expect.poll(() => get(page, '[Channel1]', 'file_bpm'), { timeout: 20_000 }).toBeGreaterThan(0);

    // MCP seek now really seeks (playposition writes are seeks)
    await mcp('deck', { deck: 1, op: 'seek', position: 0.5 });
    await expect.poll(() => get(page, '[Channel1]', 'playposition')).toBeGreaterThan(0.45);
    await mcp('deck', { deck: 1, op: 'play' });

    // ROLL: hold the 1/4 pad → loop + slip on; release → both off
    await deck1(page).locator('.pad-mode', { hasText: 'ROLL' }).click();
    const quarter = deck1(page).locator('.pad', { hasText: '1/4' });
    await quarter.hover();
    await page.mouse.down();
    await expect.poll(() => get(page, '[Channel1]', 'loop_enabled')).toBe(1);
    expect(await get(page, '[Channel1]', 'slip_enabled')).toBe(1);
    await page.mouse.up();
    await expect.poll(() => get(page, '[Channel1]', 'loop_enabled')).toBe(0);
    expect(await get(page, '[Channel1]', 'slip_enabled')).toBe(0);

    // SAMPLER: grab 1 bar of the mix from deck 1 into S1, then fire it
    await deck1(page).locator('.pad-mode', { hasText: 'SAMPLER' }).click();
    await deck1(page).locator('.pad').first().click({ button: 'right' });
    await page.locator('.ctx-item', { hasText: 'Grab 1 bar' }).hover();
    await page.locator('.ctx-submenu .ctx-item', { hasText: 'Full mix' }).click();
    await expect.poll(() => get(page, '[Sampler1]', 'track_loaded')).toBe(1);
    const dur = await get(page, '[Sampler1]', 'duration');
    expect(dur).toBeGreaterThan(1.9); // 1 bar at 120 BPM = 2 s
    expect(dur).toBeLessThan(2.1);
    await deck1(page).locator('.pad').first().click();
    await expect.poll(() => get(page, '[Sampler1]', 'play')).toBe(1);

    // PAD FX: hold ECHO → deck 1 routed into FX 4; release → unrouted
    await deck1(page).locator('.pad-mode', { hasText: 'PAD FX' }).click();
    await deck1(page).locator('.pad', { hasText: 'ECHO' }).hover();
    await page.mouse.down();
    await expect.poll(() => get(page, '[EffectRack1_EffectUnit4]', 'group_[Channel1]_enable')).toBe(1);
    await page.mouse.up();
    await expect.poll(() => get(page, '[EffectRack1_EffectUnit4]', 'group_[Channel1]_enable')).toBe(0);
    await page.screenshot({ path: 'test-results/pads.png' });
  } finally {
    await close();
  }
});
