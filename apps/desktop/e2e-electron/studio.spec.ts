import { test, expect } from '@playwright/test';
import { createSocket } from 'node:dgram';
import { launchApp } from './app.js';
test('Studio remains opt-in and sends OSC and ArtDMX only to the configured receiver', async () => {
  const socket = createSocket('udp4'),
    packets: Buffer[] = [];
  socket.on('message', (packet) => packets.push(packet));
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const app = await launchApp();
  try {
    const page = app.page;
    await page.getByRole('button', { name: 'Studio', exact: true }).click();
    const studio = page.getByRole('dialog', { name: 'DJ booth' });
    await studio.getByRole('button', { name: 'Show', exact: true }).click();
    await expect(studio.getByText('Start LAN requests')).toBeVisible();
    expect(packets).toHaveLength(0);
    await page.evaluate(async (port) => {
      await window.dj.booth!({ op: 'osc', host: '127.0.0.1', port, values: [127, 0.5, -0.25] });
      await window.dj.booth!({ op: 'lights', host: '127.0.0.1', port, values: [14, 20, 280] });
    }, socket.address().port);
    await expect.poll(() => packets.length).toBe(2);
    expect(packets[0]!.readFloatBE(20)).toBe(127);
    expect(packets[0]!.readFloatBE(28)).toBe(-0.25);
    expect(packets[1]!.length).toBe(530);
    expect(Array.from(packets[1]!.subarray(18, 21))).toEqual([14, 20, 255]);
    await page.screenshot({ path: 'test-results/studio.png' });
  } finally {
    socket.close();
    await app.close();
  }
});
