import { test, expect } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const result = (v: any) => JSON.parse(v.result.content[0].text);

test('plan a set for a venue and replan after feedback without starting transport', async () => {
  const { page, mcp, profile, close } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 5) });
    const brief = {
      crowd: 'dance',
      venue: 'bike ride',
      minutes: 1,
      curve: ['steady', 'build', 'ease'],
    };
    const plan = result(await mcp('director', { op: 'queue', brief }));
    expect(plan.set.length).toBeGreaterThan(1);
    const after = result(await mcp('director', { op: 'feedback', energy: 'ease' }));
    expect(after.set[0].stage).toBe('ease');
    expect(await page.evaluate(() => (window as any).__dj.bus.get('[Channel1]', 'play'))).toBe(0);
  } finally {
    await close();
  }
});
test('Cheerion phone direction and background edit reaches an empty deck', async () => {
  const home = process.env.TEST_LIVE_HOME,
    port = process.env.TEST_LIVE_PORT;
  test.skip(!home || !port, 'needs a disposable running Cheerion with synthetic material');
  const { page, mcp, close } = await launchApp(undefined, [], {
    CHEERION_HOME: home!,
    CHEERION_REMOTE_PORT: port!,
  });
  try {
    const link = result(await mcp('liveEdit', { op: 'connect' }));
    expect(link, JSON.stringify(link)).toMatchObject({ connected: true });
    const token = JSON.parse(readFileSync(join(home!, 'settings.json'), 'utf8')).remoteToken;
    const url = 'http://127.0.0.1:' + port + '/r/' + token + '/api/live';
    expect((await fetch(url, { method: 'POST', body: JSON.stringify({ op: 'build' }) })).ok).toBe(
      true,
    );
    await expect
      .poll(() => page.evaluate(() => (window as any).__dj.autodj.energy), { timeout: 10000 })
      .toBe('build');
    const vote = async (delta: number) =>
      fetch(url, {
        method: 'POST',
        body: JSON.stringify({ op: 'preference', signal: 'funk', delta }),
      });
    expect((await vote(1)).ok).toBe(true);
    await expect
      .poll(() => page.evaluate(() => (window as any).__dj.autodj.shared.funk), { timeout: 8000 })
      .toBeGreaterThan(0);
    expect((await vote(0)).ok).toBe(true);
    const edit = result(await mcp('liveEdit', { op: 'edit', bpm: 126, bars: 2, deck: 2 }));
    expect(edit.task).toBeTruthy();
    await expect
      .poll(
        async () => page.evaluate(() => (window as any).__dj.bus.get('[Channel2]', 'track_loaded')),
        { timeout: 45000 },
      )
      .toBe(1);
    expect(await page.evaluate(() => (window as any).__dj.bus.get('[Channel2]', 'play'))).toBe(0);
    const id = await page.evaluate(() => (window as any).__dj.performance.title(2));
    expect(id).toContain('Live ');
    await mcp('liveEdit', { op: 'edit', bars: 1, deck: 2 });
    await expect
      .poll(async () => (await page.evaluate(() => window.dj.libraryQuery({}))).length, {
        timeout: 30000,
      })
      .toBeGreaterThanOrEqual(2);
    expect(await page.evaluate(() => (window as any).__dj.performance.title(2))).toBe(id);
  } finally {
    await close();
  }
});
test('accepts live energy direction, completes a blend and reports the rehearsal', async () => {
  const { page, mcp, profile, close } = await launchApp(undefined, ['--mute-audio']);
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 5) });
    const brief = { venue: 'club', crowd: 'dance', minutes: 1, creative: true, curve: ['steady'] };
    const plan = result(await mcp('director', { op: 'queue', brief }));
    expect(plan.set.length).toBeGreaterThan(1);
    await page.locator('.pl-item', { hasText: 'Auto DJ' }).click();
    await page.evaluate(() => (window as any).__dj.bus.set('[AutoDJ]', 'transition_time', 4));
    await page.locator('.autodj-bar button', { hasText: 'start Auto DJ' }).click();
    const loaded = () =>
      page.evaluate(() => (window as any).__dj.bus.get('[Channel2]', 'track_loaded'));
    await expect.poll(loaded, { timeout: 10000 }).toBe(1);
    const trim = (value: number) =>
      page.evaluate((v) => (window as any).__dj.bus.set('[Channel2]', 'pregain', v), value);
    await trim(1);
    const baseline = result(await mcp('director', { op: 'rehearse' })).tests[0];
    await trim(0.5);
    const quieter = result(await mcp('director', { op: 'rehearse' })).tests[0];
    expect(quieter.deltaDb - baseline.deltaDb).toBeCloseTo(-6.02, 1);
    expect(quieter.blocked).toBe(false);
    expect(quieter.dipDb).toBeGreaterThanOrEqual(0);
    expect(await page.evaluate(() => (window as any).__dj.bus.get('[Channel2]', 'pregain'))).toBe(
      0.5,
    );
    await trim(1);
    const feedback = result(await mcp('director', { op: 'feedback', energy: 'build' }));
    expect(feedback.set[0].stage).toBe('build');
    await expect.poll(loaded).toBe(1);
    await page.locator('.autodj-bar button', { hasText: 'fade now' }).click();
    await expect
      .poll(async () => result(await mcp('director', { op: 'status' })).handoffs.length, {
        timeout: 15000,
      })
      .toBe(1);
    expect(await page.evaluate(() => (window as any).__dj.bus.get('[Channel2]', 'play'))).toBe(1);
  } finally {
    await close();
  }
});
