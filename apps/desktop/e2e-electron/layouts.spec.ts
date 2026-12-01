import { test, expect } from '@playwright/test';
import { launchApp } from './app.js';

test('layout presets: browse hides platters/pads and grows the library; booth hides the library', async () => {
  const { page, close } = await launchApp();
  try {
    const libH = () => page.locator('.library').evaluate((e) => e.getBoundingClientRect().height);
    const perform = await libH();
    await page.locator('.layout-switch button', { hasText: 'Browse' }).click();
    await expect(page.locator('.platter').first()).toBeHidden();
    await expect(page.locator('.pad-grid').first()).toBeHidden();
    expect(await libH()).toBeGreaterThan(perform);
    await page.screenshot({ path: 'test-results/layout-browse.png' });
    await page.locator('.layout-switch button', { hasText: 'Booth' }).click();
    await expect(page.locator('.library')).toBeHidden();
    await page.screenshot({ path: 'test-results/layout-booth.png' });
    await page.reload();
    await page.waitForSelector('.layout-switch');
    await expect(page.locator('.layout-switch button.active')).toHaveText('Booth'); // remembered
    await page.locator('.layout-switch button', { hasText: 'Perform' }).click();
    await expect(page.locator('.library')).toBeVisible();
  } finally {
    await close();
  }
});
