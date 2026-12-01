import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp } from './app.js';

type Bus = { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };

let hasFfmpeg = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  hasFfmpeg = false;
}
test.skip(!hasFfmpeg, 'needs ffmpeg to make the music video fixture');

test('music video: a display window plays the on-air deck video in sync, follows seeks and pauses', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const dir = join(profile, 'videos');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'clip.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file]);
    await mcp('library', { op: 'addFolder', path: dir });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(1);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]!.id);
    await mcp('deck', { deck: 1, op: 'load', trackId: id });
    await expect.poll(() => page.evaluate(() => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get('[Channel1]', 'track_samples')), { timeout: 20_000 }).toBeGreaterThan(0);
    await mcp('deck', { deck: 1, op: 'play' });

    // open a display window, start emitting, and tell it to show the music video
    await page.evaluate(() => window.dj.displayOpen());
    const display = await (async (): Promise<Page> => {
      for (let i = 0; i < 50; i++) {
        const p = page.context().pages().find((x) => x.url().includes('display'));
        if (p) return p;
        await page.waitForTimeout(200);
      }
      throw new Error('display window never opened');
    })();
    await page.evaluate(() => {
      const e = (window as unknown as { __dj: { outputEmitter: { start: () => void; control: (t: unknown, d: unknown) => void } } }).__dj.outputEmitter;
      e.start();
      e.control({ scope: 'all' }, { mode: 'video', fallback: 'random' });
    });
    await expect.poll(() => display.evaluate(() => document.body.classList.contains('showing-video')), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => display.evaluate(() => (document.getElementById('video') as HTMLVideoElement).readyState), { timeout: 10_000 }).toBeGreaterThanOrEqual(2);

    // in sync: video time vs the deck's audible position, sampled together
    const offset = async () => {
      const [deckSec, vidSec] = await Promise.all([
        page.evaluate(() => {
          const dj = (window as unknown as { __dj: { bus: Bus; engine: { audibleFrame: (d: number) => number } } }).__dj;
          return dj.engine.audibleFrame(0) / dj.bus.get('[Channel1]', 'track_samplerate');
        }),
        display.evaluate(() => (document.getElementById('video') as HTMLVideoElement).currentTime),
      ]);
      return vidSec - deckSec;
    };
    await page.waitForTimeout(1500);
    const offs: number[] = [];
    for (let i = 0; i < 5; i++) {
      offs.push(await offset());
      await page.waitForTimeout(200);
    }
    console.log('video - audio (s)', offs.map((o) => o.toFixed(3)).join(' '));
    expect(Math.max(...offs.map(Math.abs))).toBeLessThan(0.15);

    // a cue jump on the deck: the video follows
    await mcp('deck', { deck: 1, op: 'seek', position: 0.6 });
    await expect.poll(async () => Math.abs(await offset()), { timeout: 3000 }).toBeLessThan(0.15);
    expect(await display.evaluate(() => (document.getElementById('video') as HTMLVideoElement).currentTime)).toBeGreaterThan(15);

    // pause the deck: the video pauses
    await mcp('deck', { deck: 1, op: 'pause' });
    await expect.poll(() => display.evaluate(() => (document.getElementById('video') as HTMLVideoElement).paused), { timeout: 3000 }).toBe(true);
    // ...and holds its frame (still the video, not the visuals)
    await page.waitForTimeout(500);
    expect(await display.evaluate(() => document.body.classList.contains('showing-video'))).toBe(true);
    // real frames decoded: the test pattern is colorful, not black
    const px = await display.evaluate(() => {
      const v = document.getElementById('video') as HTMLVideoElement;
      const c = document.createElement('canvas');
      c.width = 64;
      c.height = 36;
      const g = c.getContext('2d')!;
      g.drawImage(v, 0, 0, 64, 36);
      const d = g.getImageData(0, 0, 64, 36).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i]! + d[i + 1]! + d[i + 2]!;
      return { w: v.videoWidth, mean: sum / (d.length / 4) / 3 };
    });
    expect(px.w).toBe(320);
    expect(px.mean).toBeGreaterThan(30);
  } finally {
    await close();
  }
});
