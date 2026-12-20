import { test, expect } from '@playwright/test';
test('shared booth prepares a transition, saves smart rules and sequences the kit', async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.goto('/browser.html');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'DJ booth' });
  const btn = (name: string) => panel.getByRole('button', { name, exact: true });
  await panel.getByPlaceholder('Folder / Smart crate').fill('Night / Open');
  await btn('Save rule').click();
  await panel.locator('summary').filter({ hasText: 'Night' }).click();
  await expect(btn('Open')).toBeVisible();
  await btn('A').first().click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__dj.bus.get('[Channel1]', 'track_loaded')), {
      timeout: 45000,
    })
    .toBe(1);
  await btn('Prepare').click();
  await btn('Clone to B').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__dj.bus.get('[Channel2]', 'track_loaded')), {
      timeout: 45000,
    })
    .toBe(1);
  await btn('Save pair').click();
  await expect(panel.locator('output')).toContainText('saved');
  await btn('Rehearse in PFL').click();
  await expect(panel.locator('output')).toContainText('dedicated headphone');
  await btn('Perform').click();
  await btn('Load synth kit').click();
  await expect(btn('Kick')).toBeVisible();
  await btn('Store bank').click();
  await expect(panel.locator('output')).toContainText('saved');
  await btn('Recall bank').click();
  await expect(panel.locator('output')).toContainText('restored');
  await panel.getByLabel('Pad 1 step 1', { exact: true }).click();
  await btn('Play pattern').click();
  await expect(btn('Stop pattern')).toBeVisible();
  await btn('Stop pattern').click();
  await btn('Show').click();
  await panel.getByPlaceholder('Singer · song').fill('Kay');
  await btn('Add singer').click();
  await expect(panel).toContainText('Kay');
  await btn('Close').click();
  expect(errors).toEqual([]);
});
