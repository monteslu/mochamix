import { test, expect } from '@playwright/test';

test('two real web tracks stay on beat through unity rate, overview seeks and platter release', async ({
  page,
}) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/browser.html');
  for (let i = 1; i <= 2; i++) {
    await page
      .getByTitle('Load to deck ' + i, { exact: true })
      .nth(i - 1)
      .click();
    await page.waitForFunction(
      (i) => (window as any).__dj.bus.get('[Channel' + i + ']', 'track_loaded') === 1,
      i,
      { timeout: 40000 },
    );
  }
  await expect
    .poll(() => page.locator('.library').evaluate((e) => e.clientHeight))
    .toBeGreaterThan(225);
  const result = await page.evaluate(async () => {
    const { bus, engine } = (window as any).__dj;
    const a = '[Channel1]',
      b = '[Channel2]',
      m = '[Master]';
    const wait = (n: number) => new Promise((r) => setTimeout(r, n));
    const beats = (g: string) => {
      const read = (k: string) => bus.get(g, k);
      return (
        ((read('playposition') * read('track_samples') - read('beat_first_frame')) *
          read('file_bpm')) /
        (60 * read('track_samplerate'))
      );
    };
    const errors: number[] = [];
    const sample = async () => {
      await wait(460);
      const delta = beats(a) - beats(b);
      errors.push(Math.abs(delta - Math.round(delta)));
    };
    bus.set(m, 'crossfader', 1);
    bus.set(m, 'smart_fader_enabled', 1);
    bus.set(a, 'play', 1);
    await wait(731);
    bus.set(b, 'play', 1);
    await sample();
    bus.set(m, 'crossfader', 0);
    engine.seekFraction(1, 0.4242);
    await sample();
    bus.set(b, 'scratch2_enable', 1);
    await wait(200);
    bus.set(b, 'scratch2_enable', 0);
    await sample();
    return {
      errors,
      beats: [beats(a), beats(b)],
      bpms: [bus.get(a, 'file_bpm'), bus.get(b, 'file_bpm')],
    };
  });
  expect(result.bpms[0]).not.toBe(result.bpms[1]);
  expect(result.beats[1]).toBeGreaterThan(50);
  expect(Math.max(...result.errors), JSON.stringify(result)).toBeLessThan(0.05);
});
