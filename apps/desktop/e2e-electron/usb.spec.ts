import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { _electron } from 'playwright';
import { writeClickWav } from './app.js';
import {
  buildFixtureDrive,
  TRACK1_PATH,
  TRACK2_PATH,
  TRACK3_PATH,
} from '../../../packages/interop/src/rekordbox-usb/fixture.js';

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

  // Native transfer review cannot open on headless Linux. Exercise both
  // responses in Electron's main process without bypassing review in the app.
  const app = await _electron.launch({
    executablePath: join(process.cwd(), '../../node_modules/electron/dist/electron'),
    args: [
      '--no-sandbox',
      '--ozone-platform=headless',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      process.cwd(),
    ],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: mkdtempSync(join(base, 'usb-profile-')),
      MOCHAMIX_EXTRA_DRIVE: drive,
    },
  });
  try {
    const page = await app.firstWindow();
    await page.waitForSelector('.app');
    await app.evaluate(({ dialog }) => {
      let count = 0;
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1) as Electron.MessageBoxOptions;
        if (!options.message.startsWith('Review ') || options.buttons?.[1] !== 'Import')
          throw new Error('Unexpected transfer dialog');
        return { response: count++ === 0 ? 0 : 1, checkboxChecked: false };
      };
    });
    const drives = await page.evaluate(() => window.dj.drivesList());
    expect(drives).toEqual([expect.objectContaining({ root: drive, kinds: ['rekordbox'] })]);
    await expect(page.locator('.pl-heading', { hasText: 'Devices' })).toBeVisible();
    await page.locator('.drive-import').click();
    await expect(page.locator('.drive-item .pl-empty')).toHaveText('Import cancelled');
    expect(await page.evaluate(() => window.dj.libraryCount())).toBe(0);
    await page.locator('.drive-import').click();
    await expect(page.locator('.drive-item .pl-empty')).toContainText('tracks', {
      timeout: 30_000,
    });
    const summary = await page.locator('.drive-item .pl-empty').innerText();
    console.log('import:', summary);

    const rows = await page.evaluate(
      (root) => window.dj.libraryQuery({ search: `lo:"${root}"` }),
      drive,
    );
    expect(rows.length).toBe(3);
    const one = rows.find((r) => r.location.endsWith('One More Time.mp3'))!;
    expect(one.bpm).toBeGreaterThan(0);
    const cues = await page.evaluate((id) => window.dj.libraryGetCues(id), one.id);
    expect(cues.some((c) => c.type === 1 && c.label)).toBe(true); // a named hot cue from PCO2
    await page.locator('.library-table tbody tr', { hasText: 'One More Time' }).dblclick();
    const control = (key: string) =>
      page.evaluate((k) => (window as any).__dj.bus.get('[Channel1]', k), key);
    await expect.poll(() => control('duration')).toBeGreaterThan(0);
    await expect.poll(() => control('bpm_lock')).toBe(1);
    await page.screenshot({ path: 'test-results/usb-imported.png' });
  } finally {
    await app.close();
  }
});
