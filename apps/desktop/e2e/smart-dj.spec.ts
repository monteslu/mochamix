import { test, expect } from '@playwright/test';

test('web Smart DJ chooses from bundled stems and hands off without MCP', async ({ page }) => {
  test.setTimeout(90000);
  await page.goto('/browser.html');
  const state = () =>
    page.evaluate(() => {
      const { bus, autodj } = (window as any).__dj;
      return {
        a: bus.get('[Channel1]', 'play'),
        b: bus.get('[Channel2]', 'play'),
        stems: bus.get('[Channel2]', 'has_stems'),
        loaded: bus.get('[Channel2]', 'track_loaded'),
        suggested: autodj.suggestion?.track.id,
        message: autodj.message,
      };
    });
  await page.locator('.pl-item', { hasText: 'Auto DJ' }).click();
  await page.getByLabel('Smart DJ').check();
  await page.locator('.autodj-bar input[type=number]').fill('2');
  await page.getByRole('button', { name: 'start Auto DJ' }).click();
  await expect.poll(state, { timeout: 45000 }).toMatchObject({ a: 1, b: 0, stems: 1, loaded: 1 });
  await expect(page.locator('.dj-next')).toContainText('Next');
  const next = (await state()).suggested;
  await page.getByRole('button', { name: 'skip', exact: true }).click();
  await expect
    .poll(async () => {
      const s = await state();
      return !!s.suggested && s.suggested !== next;
    })
    .toBe(true);
  await page.getByRole('button', { name: 'fade now' }).click();
  await expect.poll(state, { timeout: 30000 }).toMatchObject({ a: 0, b: 1 });
  await page.getByRole('button', { name: 'stop Auto DJ' }).click();
  await expect(page.getByText('DJ notes')).toHaveCount(0);
});

test('imports an ordered playlist from matching audio and downloads it', async ({ page }) => {
  await page.goto('/browser.html');
  await page.waitForFunction(() => !!window.dj);
  const rows = await page.evaluate(async () =>
    (await window.dj.libraryQuery({})).slice(0, 2).reverse(),
  );
  const choose = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /import \/ export/i }).click();
  await page.locator('.ctx-item', { hasText: 'Import library' }).click();
  await (
    await choose
  ).setFiles({
    name: 'Requests.m3u',
    mimeType: 'audio/x-mpegurl',
    buffer: Buffer.from('#EXTM3U\n' + rows.map((t) => t.filename).join('\n')),
  });
  await page.locator('.pl-item', { hasText: 'Requests' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /import \/ export/i }).click();
  await page.locator('.ctx-item', { hasText: 'as M3U' }).click();
  const file = await download;
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(await file.path(), 'utf8');
  expect(text.split(/\r?\n/).filter((line) => line && !line.startsWith('#'))).toEqual(
    rows.map((t) => t.filename),
  );
});
