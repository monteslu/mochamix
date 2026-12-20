import { createServer } from 'node:net';
import { it, expect } from 'vitest';
import { liveOutput, endLights, endStream } from './live-output.js';
import { execFileSync } from 'node:child_process';
async function receiver(radio: boolean) {
  let data = Buffer.alloc(0),
    ok = false;
  const srv = createServer((socket) =>
    socket.on('data', (part) => {
      data = Buffer.concat([data, Buffer.from(part)]);
      if (radio && !ok && data.includes('\r\n')) {
        ok = true;
        socket.write('OK2\r\n');
      }
    }),
  );
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw Error('No TCP port');
  return { host: '127.0.0.1', port: addr.port, read: () => data, close: () => srv.close() };
}
it('delivers OS2L beat events over loopback', async () => {
  const r = await receiver(false);
  try {
    await liveOutput({ op: 'os2l', host: r.host, port: r.port, bpm: 120, pos: 3, change: true });
    await expect.poll(() => r.read().length).toBeGreaterThan(0);
    expect(JSON.parse(r.read().toString())).toEqual({
      evt: 'beat',
      bpm: 120,
      pos: 3,
      change: true,
    });
  } finally {
    endLights();
    r.close();
  }
});
it.skipIf(!process.env.TEST_FFMPEG)('sends a real MP3 to a local v1 source receiver', async () => {
  const r = await receiver(true);
  try {
    const clip = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=12',
      '-f',
      'webm',
      'pipe:1',
    ]);
    await liveOutput({ op: 'radio', host: r.host, port: r.port, password: 'dummy' });
    await liveOutput({ op: 'chunk', data: Uint8Array.from(clip).buffer });
    await expect.poll(() => r.read().length).toBeGreaterThan(4096);
    expect(r.read().includes('audio/mpeg')).toBe(true);
    expect(r.read().includes('ID3')).toBe(true);
  } finally {
    endStream();
    r.close();
  }
});
it.skipIf(!process.env.TEST_RTMP)(
  'encodes and publishes to a disposable local RTMP listener',
  async () => {
    const { spawn } = await import('node:child_process');
    const tcp = createServer();
    await new Promise<void>((ok) => tcp.listen(0, '127.0.0.1', ok));
    const addr = tcp.address();
    if (!addr || typeof addr === 'string') throw Error('Missing receiver');
    await new Promise<void>((ok) => tcp.close(() => ok()));
    const url = 'rtmp://127.0.0.1:' + addr.port + '/live/test';
    const receiver = spawn('ffmpeg', [
      '-hide_banner',
      '-listen',
      '1',
      '-i',
      url,
      '-t',
      '1',
      '-f',
      'null',
      '-',
    ]);
    let log = '';
    receiver.stderr.on('data', (b) => (log += b.toString()));
    try {
      const webm = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=192x108:rate=15',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440',
          '-t',
          '10',
          '-c:v',
          'libvpx',
          '-threads',
          '2',
          '-deadline',
          'realtime',
          '-f',
          'webm',
          'pipe:1',
        ],
        { maxBuffer: 4000000 },
      );
      await liveOutput({ op: 'stream', url });
      await liveOutput({ op: 'chunk', data: Uint8Array.from(webm).buffer });
      await expect
        .poll(() => log.includes('Video: h264') && log.includes('Audio: aac'), { timeout: 10000 })
        .toBe(true);
    } finally {
      endStream();
      receiver.kill();
    }
  },
  20000,
);
