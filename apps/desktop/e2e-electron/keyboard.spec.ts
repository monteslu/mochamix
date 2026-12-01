import { test, expect } from '@playwright/test';
import { launchApp } from './app.js';

test('keyboard: Mixxx default layout drives the bus, ignored while typing', async () => {
  const { page, close } = await launchApp();
  try {
    const get = (g: string, k: string) =>
      page.evaluate(([g, k]) => (window as unknown as { __dj: { bus: { get: (g: string, k: string) => number } } }).__dj.bus.get(g!, k!), [g, k]);
    await page.locator('.titlebar, header, body').first().click({ position: { x: 5, y: 5 } }).catch(() => {});
    expect(await get('[Master]', 'crossfader')).toBeCloseTo(0, 5);
    await page.keyboard.press('h'); // crossfader_up: +1/10 of the -1..1 range
    expect(await get('[Master]', 'crossfader')).toBeCloseTo(0.2, 5);
    await page.keyboard.press('Shift+g'); // crossfader_down_small
    expect(await get('[Master]', 'crossfader')).toBeCloseTo(0.18, 5);
    await page.keyboard.press('t'); // pfl toggle on deck 1
    expect(await get('[Channel1]', 'pfl')).toBe(1);
    await page.keyboard.press('t');
    expect(await get('[Channel1]', 'pfl')).toBe(0);
    // typing in the search box must not trigger controls
    await page.locator('.library-search').fill('');
    await page.locator('.library-search').type('t');
    expect(await get('[Channel1]', 'pfl')).toBe(0);
  } finally {
    await close();
  }
});
