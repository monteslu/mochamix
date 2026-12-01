import { test, expect, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { launchApp, makeMusicFolder } from './app.js';

/**
 * The real app against Ableton's own Link implementation: LINKHUT_BIN = LinkHutSilent
 * built from github.com/Ableton/link with the discovery port changed to 20899, which the
 * app also uses here (MOCHAMIX_LINK_PORT), so nothing joins a real session on the LAN.
 */
type Bus = { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };
const get = (page: Page, g: string, k: string) =>
  page.evaluate(([g, k]) => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get(g!, k!), [g, k]);

test.skip(!process.env.LINKHUT_BIN, 'set LINKHUT_BIN to a private-port LinkHutSilent');

test('Ableton Link: joins LinkHut, a SYNC deck follows its tempo and bar phase, a leader deck sets the session tempo', async () => {
  const hut = spawn(process.env.LINKHUT_BIN!, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let hutTempo = 0;
  let hutPeers = 0;
  let buf = '';
  hut.stdout.on('data', (d: Buffer) => {
    buf += d.toString();
    const lines = buf.split(/[\r\n]/);
    buf = lines.pop() ?? '';
    for (const l of lines) {
      const f = l.split('|').map((x) => x.trim());
      if (f.length >= 7 && (f[0] === 'yes' || f[0] === 'no') && !Number.isNaN(Number(f[5]))) {
        hutPeers = Number(f[1]);
        hutTempo = Number(f[5]);
      }
    }
  });
  hut.stdin.write('a');
  await new Promise((r) => setTimeout(r, 1200)); // its session is older, so it leads
  const { page, mcp, close, profile } = await launchApp(undefined, [], { MOCHAMIX_LINK_PORT: '20899' });
  try {
    const folder = makeMusicFolder(profile, 2); // 120 and 124 BPM click tracks
    await mcp('library', { op: 'addFolder', path: folder });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(2);
    await page.locator('.link-btn').click();
    await expect(page.locator('.link-btn .link-peers')).toHaveText('1', { timeout: 10_000 });
    await expect.poll(() => hutPeers, { timeout: 5000 }).toBe(1);
    await expect(page.locator('.link-btn .link-bpm')).toHaveText('120.0');

    // deck 1: the 124 BPM track, SYNC on, play -> it follows Link at 120, on the bar phase
    const ids = await page.evaluate(() => window.dj.libraryQuery({}).then((r: Array<{ id: number; bpm: number }>) => r));
    const t124 = ids.find((t) => Math.round(t.bpm) === 124) ?? ids[1]!;
    await mcp('deck', { op: 'load', deck: 1, trackId: t124.id });
    await expect.poll(() => get(page, '[Channel1]', 'file_bpm'), { timeout: 20_000 }).toBeGreaterThan(0);
    await page.evaluate(() => {
      const b = (window as unknown as { __dj: { bus: Bus } }).__dj.bus;
      b.set('[Channel1]', 'sync_enabled', 1);
      b.set('[Channel1]', 'play', 1);
    });
    // exact tempo plus at most the 0.3% phase trim
    await expect.poll(async () => Math.abs((await get(page, '[Channel1]', 'bpm')) / 120 - 1), { timeout: 5000 }).toBeLessThan(0.0035);
    await new Promise((r) => setTimeout(r, 1500));
    // bar phase: the deck beat being HEARD vs the Link beat, mod 4, at the same instant
    const errs = await page.evaluate(async () => {
      const dj = (window as unknown as { __dj: { bus: Bus; link: { beat: () => number }; engine: { audibleFrame: (d: number) => number } } }).__dj;
      const out: number[] = [];
      for (let i = 0; i < 20; i++) {
        const fb = dj.bus.get('[Channel1]', 'file_bpm');
        const sr = dj.bus.get('[Channel1]', 'track_samplerate');
        const first = Math.max(0, dj.bus.get('[Channel1]', 'beat_first_frame'));
        const idx = (dj.engine.audibleFrame(0) - first) / ((60 / fb) * sr);
        let d = (((idx - dj.link.beat()) % 4) + 4) % 4;
        if (d > 2) d -= 4;
        out.push(d);
        await new Promise((r) => setTimeout(r, 100));
      }
      return out;
    });
    console.log('phase errs', errs.map((e) => e.toFixed(4)).join(' '));
    const med = [...errs].sort((a, b) => a - b)[10]!;
    expect(Math.abs(med)).toBeLessThan(0.04); // within 20 ms at 120 BPM
    expect(Math.max(...errs.map(Math.abs))).toBeLessThan(0.08);

    // make deck 1 the leader and move its tempo: LinkHut follows
    await page.evaluate(() => {
      const b = (window as unknown as { __dj: { bus: Bus } }).__dj.bus;
      b.set('[Channel1]', 'sync_enabled', 0);
      b.set('[Channel1]', 'sync_leader', 1);
    });
    // rate is Mixxx-signed (rate_dir -1: a negative value speeds up): -0.25 x 10% = +2.5%
    await mcp('deck', { op: 'rate', deck: 1, value: -0.25 });
    await expect.poll(() => hutTempo, { timeout: 5000 }).toBeGreaterThan(124.5);
    const deckBpm = await get(page, '[Channel1]', 'bpm');
    expect(Math.abs(hutTempo - deckBpm)).toBeLessThan(0.05);
    await page.screenshot({ path: 'test-results/link.png' });
  } finally {
    await close();
    hut.stdin.write('q');
    hut.kill();
  }
});
