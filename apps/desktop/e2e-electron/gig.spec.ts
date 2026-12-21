import { test, expect } from '@playwright/test';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { launchApp, writeClickWav } from './app.js';

test('discovers only completed Cheerion mixes once and records explicit crowd signals', async () => {
  const home = process.env.CHEERION_TEST_HANDOFF ?? mkdtempSync(join(tmpdir(), 'gig-'));
  const folder = join(home, 'exports', 'Handoff');
  mkdirSync(folder, { recursive: true });
  const mix = join(folder, 'Handoff (Extended Mix).wav');
  const side = mix + '.mochamix.json';
  function stamp(file: string) {
    const { size, mtimeMs } = statSync(file);
    writeFileSync(
      file + '.mochamix.json',
      JSON.stringify({
        file: basename(file),
        size,
        mtimeMs,
        bpm: 126,
        projectId: 'second',
        version: 1,
      }),
    );
  }
  if (!process.env.CHEERION_TEST_HANDOFF) {
    writeClickWav(mix, 5, 126);
    stamp(mix);
  }
  const { projectId } = JSON.parse(readFileSync(side, 'utf8'));
  const pending = join(folder, 'Draft.wav');
  writeClickWav(pending, 4, 126);
  const { page, mcp, close } = await launchApp(undefined, [], { CHEERION_HOME: home });
  const rows = () => page.evaluate(() => window.dj.libraryQuery({}));
  try {
    expect(await rows()).toHaveLength(0);
    const result = await page.evaluate(() => window.dj.gig!({ op: 'watch', enabled: true }));
    expect(result.added).toBe(1);
    expect(await rows()).toHaveLength(1);
    expect((await page.evaluate(() => window.dj.gig!({ op: 'scan' }))).added).toBe(0);
    const trackId = (await rows())[0]!.id;
    await mcp('gig', { op: 'rate', trackId, rating: 1, bpm: 128 });
    stamp(pending);
    await mcp('gig', { op: 'scan' });
    expect(await rows()).toHaveLength(2);
    const fromId = (await rows()).find((t) => t.id !== trackId)!.id;
    await page.evaluate((args) => window.dj.gig!({ op: 'rate', ...args, rating: -1 }), {
      trackId,
      fromId,
    });
    const votes = readFileSync(join(home, 'crowd.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    expect(votes[0]).toMatchObject({ song: { projectId, bpm: 128 }, rating: 1 });
    expect(votes[1]).toMatchObject({
      song: { projectId },
      from: { projectId: 'second' },
      rating: -1,
    });
  } finally {
    await close();
  }
});
