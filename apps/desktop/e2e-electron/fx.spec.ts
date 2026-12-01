import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { launchApp, makeMusicFolder, writeClickWav } from './app.js';

type Bus = { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };

test('FX send: routing a deck at mix 0 leaves its level unchanged (no dry doubling); rack renders', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    // a steady tone: a click track's spiky level makes a mean-level comparison noisy
    const tone = join(profile, 'tone.wav');
    writeClickWav(tone, 30, 120, true);
    await mcp('deck', { deck: 1, op: 'load', path: tone });
    await expect.poll(() => page.evaluate(() => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get('[Channel1]', 'track_samples')), { timeout: 20_000 }).toBeGreaterThan(0);
    await mcp('deck', { deck: 1, op: 'play' });
    const level = () =>
      page.evaluate(async () => {
        const bus = (window as unknown as { __dj: { bus: Bus } }).__dj.bus;
        let sum = 0;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 50));
          sum += bus.get('[Master]', 'vu_meter');
        }
        return sum / 20;
      });
    await page.waitForTimeout(2000);
    const before = await level();
    await page.evaluate(() => {
      const bus = (window as unknown as { __dj: { bus: Bus } }).__dj.bus;
      bus.set('[EffectRack1_EffectUnit1]', 'mix', 0);
      bus.set('[EffectRack1_EffectUnit1]', 'group_[Channel1]_enable', 1);
    });
    await page.waitForTimeout(400);
    const routed = await level();
    await page.evaluate(() => {
      const bus = (window as unknown as { __dj: { bus: Bus } }).__dj.bus;
      bus.set('[EffectRack1_EffectUnit1]', 'group_[Channel1]_enable', 0);
    });
    await page.waitForTimeout(400);
    const after = await level();
    console.log('unrouted again', after.toFixed(3));
    expect(after / before).toBeGreaterThan(0.9);
    console.log('master level before', before.toFixed(3), 'routed@mix0', routed.toFixed(3));
    expect(before).toBeGreaterThan(0.01);
    expect(routed / before).toBeGreaterThan(0.9);
    expect(routed / before).toBeLessThan(1.1); // was ~2x (+6 dB) before the send/return fix

    await page.locator('button', { hasText: /^FX$/ }).click();
    await expect(page.locator('.fx-unit')).toHaveCount(4);
    await page.screenshot({ path: 'test-results/fx-rack.png' });
  } finally {
    await close();
  }
});
