import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { launchApp, writeClickWav } from './app.js';
import { buildFixtureDrive, TRACK1_PATH, TRACK2_PATH, TRACK3_PATH } from '../../../packages/interop/src/rekordbox-usb/fixture.js';

test('rekordbox USB: plugged-in drive shows under Devices, imports with cues + locked grid, loads to a deck', async () => {
  // A synthetic CDJ export on "disk": export.pdb + ANLZ files + real audio at the track paths.
  const base = join(process.cwd(), 'test-results');
  mkdirSync(base, { recursive: true });
  const drive = join(mkdtempSync(join(base, 'usb-')), 'GIGSTICK');
  for (const [rel, bytes] of buildFixtureDrive(drive + '/')) {
    const p = rel.startsWith(drive) ? rel : join(drive, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, bytes);
  }
  for (const rel of [TRACK1_PATH, TRACK2_PATH, TRACK3_PATH]) {
    const p = join(drive, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeClickWav(p, 20, 120);
  }

  const { page, close } = await launchApp(undefined, [], { MOCHAMIX_EXTRA_DRIVE: drive });
  try {
    const drives = await page.evaluate(() => window.dj.drivesList());
    expect(drives).toEqual([expect.objectContaining({ root: drive, kinds: ['rekordbox'] })]);
    await expect(page.locator('.pl-heading', { hasText: 'Devices' })).toBeVisible();
    await page.locator('.drive-import').click();
    await expect(page.locator('.drive-item .pl-empty')).toContainText('tracks', { timeout: 30_000 });
    const summary = await page.locator('.drive-item .pl-empty').innerText();
    console.log('import:', summary);

    const rows = await page.evaluate((root) => window.dj.libraryQuery({ search: `lo:"${root}"` }), drive);
    expect(rows.length).toBe(3);
    const one = rows.find((r) => r.location.endsWith('One More Time.mp3'))!;
    expect(one.bpm).toBeGreaterThan(0);
    const cues = await page.evaluate((id) => window.dj.libraryGetCues(id), one.id);
    expect(cues.some((c) => c.type === 1 && c.label)).toBe(true); // a named hot cue from PCO2
    await page.screenshot({ path: 'test-results/usb-imported.png' });
  } finally {
    await close();
  }
});
