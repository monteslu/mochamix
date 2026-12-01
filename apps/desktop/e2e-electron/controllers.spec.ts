import { test, expect } from '@playwright/test';
import { launchApp } from './app.js';

test('controller mappings run in their own realm: loading Launchpad Mini leaves the app clean; HID mappings are listed', async () => {
  const { page, close } = await launchApp();
  try {
    const r = await page.evaluate(async () => {
      const dj = (window as unknown as { __dj: { controllers: { init: () => Promise<unknown>; loadMixxxMapping: (f: string, m?: boolean) => Promise<unknown> } } }).__dj;
      try {
        await dj.controllers.init();
      } catch {
        /* no MIDI on the test box: the mapping still loads, just unattached */
      }
      await dj.controllers.loadMixxxMapping('Novation-Launchpad-Mini.midi.xml', true);
      const keys: string[] = [];
      for (const k in {}) keys.push(k);
      return { keys, toInt: typeof (String.prototype as unknown as { toInt?: unknown }).toInt };
    });
    expect(r.keys).toEqual([]);
    expect(r.toInt).toBe('undefined');
    const list = await page.evaluate(() => window.dj.controllersList());
    expect(list.some((m) => m.file === 'Traktor Kontrol S4 MK3.hid.xml')).toBe(true);
  } finally {
    await close();
  }
});
