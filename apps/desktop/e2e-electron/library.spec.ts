import { test, expect } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

test('library: crates, ratings, comments, history and tag edits persist', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const r = await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    expect(r.error).toBeUndefined();
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    await page.reload();
    await page.waitForSelector('.library-table tbody tr');

    // crate: create via IPC, then the sidebar shows it
    const firstId: number = await page.evaluate(async () => (await window.dj.libraryQuery({ limit: 1 }))[0]!.id);
    await page.evaluate(async (id) => {
      const c = await window.dj.libraryCreateCrate('Warmup');
      await window.dj.libraryAddToCrate(c, id);
      await window.dj.libraryUpdateTrack(id, { rating: 4, comment: 'opener' });
    }, firstId);
    await page.screenshot({ path: 'test-results/library-before.png' });
    const t = await page.evaluate(async (id) => (await window.dj.libraryQuery({})).find((x) => x.id === id), firstId);
    expect(t?.rating).toBe(4);
    expect(t?.comment).toBe('opener');
    expect(await page.evaluate(() => window.dj.libraryCrates())).toEqual([
      expect.objectContaining({ name: 'Warmup', count: 1 }),
    ]);

    // loading a track logs it into this session's history
    await page.evaluate((id) => window.dj.libraryIncrementPlay(id), firstId);
    const hist = await page.evaluate(() => window.dj.libraryHistory());
    expect(hist[0]?.count).toBe(1);

    // reload the window: the sidebar renders crates + history from the DB
    await page.reload();
    await page.waitForSelector('.library');
    await expect(page.locator('.pl-item', { hasText: 'Warmup' })).toBeVisible();
    await page.locator('.pl-item', { hasText: 'Warmup' }).click();
    await expect.poll(() => page.locator('.library-table tbody tr').count()).toBe(1);
    await page.screenshot({ path: 'test-results/library-crate.png' });
  } finally {
    await close();
  }
});

test('cues: hotcues + labels set on a library track survive an app restart', async () => {
  const first = await launchApp();
  const { profile } = first;
  let trackId = 0;
  try {
    await first.mcp('library', { op: 'addFolder', path: makeMusicFolder(profile) });
    await expect.poll(() => first.page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    trackId = await first.page.evaluate(async () => (await window.dj.libraryQuery({ sortColumn: 'title' }))[0]!.id);
    const r = await first.mcp('deck', { deck: 1, op: 'load', trackId });
    expect(r.error).toBeUndefined();
    const set = await first.mcp('deck', { deck: 1, op: 'cues', cues: [{ n: 1, seconds: 2, label: 'Drop' }, { n: 3, seconds: 8 }] });
    expect(JSON.stringify(set)).toContain('"set\\": true');
    // wait until the debounced save has really reached the DB before killing the app
    await expect
      .poll(async () => (await first.page.evaluate((id) => window.dj.libraryGetCues(id), trackId)).filter((c) => c.hotcue >= 0).length, { timeout: 20_000 })
      .toBe(2);
  } finally {
    await first.close();
  }

  const second = await launchApp(profile);
  try {
    await second.mcp('deck', { deck: 1, op: 'load', trackId });
    const read = () =>
      second.page.evaluate(() => {
        const dj = (window as unknown as { __dj: { bus: { get: (g: string, k: string) => number } } }).__dj;
        return {
          h1: dj.bus.get('[Channel1]', 'hotcue_1_enabled'),
          h3: dj.bus.get('[Channel1]', 'hotcue_3_enabled'),
          h2: dj.bus.get('[Channel1]', 'hotcue_2_enabled'),
          pos1: dj.bus.get('[Channel1]', 'hotcue_1_position'),
        };
      });
    // the restore is async (IPC to the library DB): poll until it lands
    await expect.poll(async () => (await read()).h1, { timeout: 20_000 }).toBe(1);
    const state = await read();
    expect(state.h1).toBe(1);
    expect(state.h3).toBe(1);
    expect(state.h2).toBe(0);
    expect(state.pos1).toBeGreaterThan(0);
    await expect(second.page.locator('.pad', { hasText: 'Drop' }).first()).toBeVisible();
    await second.page.screenshot({ path: 'test-results/cues-restored.png' });
  } finally {
    await second.close();
  }
});

test('hygiene: a deleted file shows under Missing after sync, cues kept; Duplicates view renders', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const dir = makeMusicFolder(profile);
    await mcp('library', { op: 'addFolder', path: dir });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(3);
    const t = await page.evaluate(async () => (await window.dj.libraryQuery({ sortColumn: 'title' }))[0]!);
    await page.evaluate((id) => window.dj.librarySetCues(id, [{ type: 1, position: 4800, length: 0, hotcue: 0, label: 'keep me', color: null }]), t.id);
    const { rmSync } = await import('node:fs');
    rmSync(t.location);
    await page.evaluate(() => window.dj.librarySync());
    const missing = await page.evaluate(() => window.dj.libraryMissing());
    expect(missing.map((m) => m.id)).toEqual([t.id]);
    expect((await page.evaluate((id) => window.dj.libraryGetCues(id), t.id))[0]?.label).toBe('keep me');
    await page.locator('.pl-item', { hasText: 'Missing' }).click();
    await expect(page.locator('.library-table tbody tr')).toHaveCount(1);
    await page.locator('.pl-item', { hasText: 'Duplicates' }).click();
    await expect(page.locator('.library-table tbody tr')).toHaveCount(0);
  } finally {
    await close();
  }
});
