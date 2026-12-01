import { test, expect } from '@playwright/test';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp } from './app.js';

/**
 * Real Whisper transcription of a real vocal stem (a bundled demo song), with the small
 * whisper-tiny model on the CPU (wasm) so it runs anywhere. Opt-in: it downloads the model
 * (~40 MB) on first run. RUN_WHISPER=1 to run.
 */
test.skip(!process.env.RUN_WHISPER, 'set RUN_WHISPER=1 (downloads whisper-tiny on first run)');

test('lyrics transcription: Whisper over a vocal stem produces timed lines with word times', async () => {
  test.setTimeout(15 * 60_000);
  const { page, mcp, close, profile } = await launchApp();
  try {
    const dir = join(profile, 'demo');
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(process.cwd(), 'dist-renderer', 'demo-songs', '60tigres-garage.stem.mp4'), join(dir, 'garage.stem.mp4'));
    await mcp('library', { op: 'addFolder', path: dir });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 60_000 }).toBe(1);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]!.id);
    await mcp('deck', { deck: 1, op: 'load', trackId: id });
    await expect(page.locator('.deck').first().locator('.lyric-none button')).toBeVisible({ timeout: 30_000 });
    page.on('console', (m) => {
      if (m.text().includes('[lyrics]')) console.log(m.text());
    });
    const t0 = Date.now();
    const l = await page.evaluate(async () => {
      const dj = (window as unknown as { __dj: { lyrics: { transcribe: (d: number, o: object) => Promise<{ lines: Array<{ t: number; e?: number; text: string; words?: unknown[] }> }> } } }).__dj;
      const status: string[] = [];
      const t = dj.lyrics as unknown as { onChange: (f: () => void) => void; busy: Map<number, string> };
      t.onChange(() => {
        const b = t.busy.get(0);
        if (b) status.push(b);
      });
      try {
        return await dj.lyrics.transcribe(0, { model: 'onnx-community/whisper-tiny_timestamped', device: 'wasm' });
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.stack ?? e.message : JSON.stringify(e)} | status: ${status.slice(-6).join(' / ')}`);
      }
    });
    console.log(`transcribed in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${l.lines.length} lines`);
    console.log(l.lines.map((x) => `${x.t.toFixed(1)}s [${x.words?.length ?? 0}w] ${x.text}`).join('\n'));
    // whisper-tiny on a Spanish rock vocal hears only some of it (the shipped default is
    // large-v3-turbo on WebGPU); this checks the pipeline, not the model's accuracy
    expect(l.lines.length).toBeGreaterThan(0);
    for (let i = 1; i < l.lines.length; i++) expect(l.lines[i]!.t).toBeGreaterThanOrEqual(l.lines[i - 1]!.t);
    expect(l.lines.some((x) => (x.words?.length ?? 0) > 1)).toBe(true);
    // stored and shown: the strip replaces the button and follows playback
    const dur = await page.evaluate(() => (window as unknown as { __dj: { bus: { get: (g: string, k: string) => number } } }).__dj.bus.get('[Channel1]', 'duration'));
    await mcp('deck', { deck: 1, op: 'seek', position: (l.lines[0]!.t + 0.2) / dur });
    await expect(page.locator('.deck').first().locator('.lyric-now')).toBeVisible({ timeout: 5000 });
    const stored = await page.evaluate((id) => window.dj.libraryLyrics(id), id);
    expect(stored?.source).toBe('whisper');
  } finally {
    await close();
  }
});
