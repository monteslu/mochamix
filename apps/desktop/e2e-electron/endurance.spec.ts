import { test, expect } from '@playwright/test';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchApp } from './app.js';

// Opt in with MOCHA_SOAK_DIR pointing at a folder containing only stem MP4s.
// Keep private recordings and the isolated profile outside the repository.
test('continuous Auto DJ stem playback and master capture', async () => {
  const folder = process.env.MOCHA_SOAK_DIR;
  test.skip(!folder, 'requires local stem fixtures');
  const seconds = Number(process.env.MOCHA_SOAK_SECONDS ?? 7200);
  expect(Number.isFinite(seconds) && seconds >= 10).toBe(true);
  test.setTimeout((seconds + 600) * 1000);
  const profile = mkdtempSync(join(resolve(folder!, '..'), 'rehearsal-'));
  console.log('Recording in', profile);
  const { page, mcp, close } = await launchApp(profile, ['--mute-audio']);
  try {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const scan = await mcp('library', { op: 'addFolder', path: resolve(folder!) });
    expect(scan.result).toBeDefined();
    expect(scan.result?.isError).toBeFalsy();
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const tracks = await window.dj.libraryQuery({});
            return tracks.length >= 2 && tracks.every((t) => t.bpm > 0);
          }),
        { timeout: 180000 },
      )
      .toBe(true);
    const rows = await page.evaluate(() => window.dj.libraryQuery({}));
    for (const { id } of rows) {
      const prepare = async (op: string, token?: string) => {
        const response = await mcp('prepare', { op, trackId: id, token });
        const data = response.result?.content?.[0]?.text;
        if (!data) throw new Error('No preparation result for track ' + id);
        const result = JSON.parse(data);
        expect(result.error).toBeUndefined();
        return result;
      };
      const preview = await prepare('preview');
      const applied = await prepare('apply', preview.token);
      expect(applied.locked).toBe(true);
    }
    await page.exposeFunction('appendMaster', (data: string) =>
      appendFileSync(join(profile, 'master.webm'), Buffer.from(data, 'base64')),
    );
    await page.evaluate(async (duration) => {
      const w = window as any;
      const { engine, bus, autodj } = w.__dj;
      const tracks = await window.dj.libraryQuery({});
      await engine.start();
      const dest = engine.audioContext.createMediaStreamDestination();
      engine.getBuses().master.connect(dest);
      const recorder = new MediaRecorder(dest.stream, {
        mimeType: 'audio/webm;codecs=opus',
        audioBitsPerSecond: 192000,
      });
      let pending = Promise.resolve();
      recorder.ondataavailable = (e) => {
        pending = pending.then(async () => {
          const bytes = new Uint8Array(await e.data.arrayBuffer());
          let data = '';
          for (let i = 0; i < bytes.length; i += 16000)
            data += String.fromCharCode(...bytes.subarray(i, i + 16000));
          await w.appendMaster(btoa(data));
        });
      };
      w.capture = recorder;
      w.finish = () =>
        new Promise<void>((done, fail) => {
          recorder.onstop = () => pending.then(done, fail);
          recorder.stop();
        });
      autodj.setQueue(
        Array.from(
          { length: Math.ceil(duration / 10) + 4 },
          (_, i) => tracks[i % tracks.length]!.id,
        ),
      );
      autodj.setSmart(true);
      bus.set('[Master]', 'gain', 0.5); // leave 6 dB of overlap headroom
      bus.set('[AutoDJ]', 'transition_time', 12);
      bus.set('[AutoDJ]', 'enabled', 1);
    }, seconds);
    await expect
      .poll(() => page.evaluate(() => (window as any).__dj.bus.get('[Channel1]', 'play')), {
        timeout: 60000,
      })
      .toBe(1);
    const start = await page.evaluate(() => {
      (window as any).capture.start(2000);
      return (window as any).__dj.engine.audioContext.currentTime as number;
    });
    let initialQueue = 0;
    for (;;) {
      const state = await page.evaluate((t) => {
        const { engine, bus, autodj, performance } = (window as any).__dj;
        return {
          elapsed: engine.audioContext.currentTime - t,
          queue: Number(autodj.queue.length),
          enabled: bus.get('[AutoDJ]', 'enabled'),
          fade: bus.get('[Master]', 'crossfader'),
          decks: [1, 2].map((n) => {
            const get = (key: string) => bus.get('[Channel' + n + ']', key);
            return {
              title: performance.title(n),
              play: get('play'),
              position: get('playposition'),
              stems: get('has_stems'),
            };
          }),
        };
      }, start);
      appendFileSync(join(profile, 'set.jsonl'), JSON.stringify(state) + '\n');
      initialQueue ||= state.queue;
      expect(state.enabled).toBe(1);
      expect(state.decks.some((d) => d.play && d.stems)).toBe(true);
      if (state.elapsed >= seconds + 4) {
        await page.evaluate(() => (window as any).finish());
        if (seconds >= 7200) expect(initialQueue - state.queue).toBeGreaterThan(1);
        break;
      }
      await new Promise((done) => setTimeout(done, 3000));
    }
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
});
