import { test, expect, type Page } from '@playwright/test';
import { join } from 'node:path';
import { generateTimecode } from '@dj/dsp-wasm';
import { launchApp, writeClickWav } from './app.js';

type Bus = { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };
const get = (page: Page, k: string) =>
  page.evaluate((k) => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get('[Channel1]', k), k);

test('DVS: a Serato timecode on the deck input drives speed and absolute position', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const track = join(profile, 'long.wav');
    writeClickWav(track, 60, 120);
    await mcp('deck', { deck: 1, op: 'load', path: track });
    await expect.poll(() => get(page, 'track_samples'), { timeout: 20_000 }).toBeGreaterThan(0);

    // 8 s of record starting 20 s in, played into deck 1's vinyl input (looping is fine:
    // absolute mode follows the jump back, like a needle drop)
    const sr = 48000;
    const tc = generateTimecode({ sampleRate: sr, seconds: 8, pitch: 1, startMs: 20_000 });
    const b64 = (a: Float32Array) => Buffer.from(a.buffer).toString('base64');
    await page.evaluate(
      ({ l, r, sr }) => {
        const dj = (window as unknown as { __dj: { bus: Bus; engine: { ctx: AudioContext; setVinylInputNode: (d: number, n: AudioNode | null) => void } } }).__dj;
        const dec = (s: string) => new Float32Array(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer);
        const ctx = dj.engine.ctx;
        const buf = ctx.createBuffer(2, dec(l).length, sr);
        buf.copyToChannel(dec(l), 0);
        buf.copyToChannel(dec(r), 1);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        dj.engine.setVinylInputNode(0, src);
        src.start();
        (window as unknown as { __tc: AudioBufferSourceNode }).__tc = src;
      },
      { l: b64(tc.left), r: b64(tc.right), sr },
    );
    await page.locator('.vinyl-btn').first().click();
    await expect.poll(() => get(page, 'vinylcontrol_status'), { timeout: 5000 }).toBe(1);
    await expect(page.locator('.vinyl-btn').first()).toHaveAttribute('data-status', '1'); // green: locked
    await expect.poll(() => get(page, 'vinylcontrol_rate'), { timeout: 3000 }).toBeCloseTo(1, 1);
    // absolute: the deck sits where the record is (20 s + however long it has played)
    const at = async () => (await get(page, 'playposition')) * (await get(page, 'duration'));
    const p1 = await at();
    expect(p1).toBeGreaterThan(20);
    expect(p1).toBeLessThan(28.5);

    // speed up the platter 6%: the deck follows
    await page.evaluate(() => ((window as unknown as { __tc: AudioBufferSourceNode }).__tc.playbackRate.value = 1.06));
    await expect.poll(() => get(page, 'vinylcontrol_rate'), { timeout: 3000 }).toBeGreaterThan(1.05);
    expect(await get(page, 'vinylcontrol_rate')).toBeLessThan(1.07);

    // stop the platter: the deck stops
    await page.evaluate(() => (window as unknown as { __tc: AudioBufferSourceNode }).__tc.stop());
    await expect.poll(async () => Math.abs(await get(page, 'vinylcontrol_rate')), { timeout: 3000 }).toBeLessThan(0.01);
    const s1 = await at();
    await page.waitForTimeout(500);
    expect(Math.abs((await at()) - s1)).toBeLessThan(0.02);
    await expect(page.locator('.vinyl-btn').first()).toHaveAttribute('data-status', '3'); // red: no timecode

    await page.locator('button[title="Preferences"]').click();
    await page.locator('.prefs-tab, button', { hasText: 'Vinyl Control' }).first().click();
    await expect(page.locator('.vinyl-deck')).toHaveCount(2);
    await page.screenshot({ path: 'test-results/vinyl-prefs.png' });
  } finally {
    await close();
  }
});
