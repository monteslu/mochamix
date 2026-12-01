import { test, expect } from '@playwright/test';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { launchApp, makeMusicFolder } from './app.js';

test('broadcast: streams the master as WebM to an Icecast-style PUT source, with auth + ice headers', async () => {
  // a minimal Icecast stand-in: accepts PUT /live with source auth and counts bytes
  let req: IncomingMessage | null = null;
  const chunks: Buffer[] = [];
  let ended = false;
  const server = createServer((r, res) => {
    req = r;
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => {
      ended = true;
      res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;

  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 1) });
    await expect.poll(() => page.evaluate(() => window.dj.libraryCount()), { timeout: 30_000 }).toBe(1);
    const id = await page.evaluate(async () => (await window.dj.libraryQuery({}))[0]!.id);
    await mcp('deck', { deck: 1, op: 'load', trackId: id });
    await mcp('deck', { deck: 1, op: 'play' });
    await page.evaluate(
      (p) => window.dj.settingsSet('broadcast', JSON.stringify({ host: '127.0.0.1', port: p, mount: '/live', password: 'hackme', name: 'Test Stream' })),
      port,
    );
    await mcp('control', { op: 'set', group: '[Shoutcast]', key: 'enabled', value: 1 });
    await expect.poll(() => Buffer.concat(chunks).length, { timeout: 15_000 }).toBeGreaterThan(4000);
    const r = req as unknown as IncomingMessage;
    expect(r.method).toBe('PUT');
    expect(r.url).toBe('/live');
    expect(r.headers.authorization).toBe(`Basic ${Buffer.from('source:hackme').toString('base64')}`);
    expect(r.headers['content-type']).toBe('audio/webm');
    expect(r.headers['ice-name']).toBe('Test Stream');
    expect([...Buffer.concat(chunks).subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]); // WebM/EBML magic
    const status = await mcp('control', { op: 'get', group: '[Shoutcast]', key: 'status' });
    expect(JSON.parse(status.result!.content![0]!.text!).value).toBe(2); // live
    await mcp('control', { op: 'set', group: '[Shoutcast]', key: 'enabled', value: 0 });
    await expect.poll(() => ended, { timeout: 10_000 }).toBe(true);
  } finally {
    await close();
    server.close();
  }
});
