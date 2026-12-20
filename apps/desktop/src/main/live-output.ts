import { createConnection, type Socket } from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { BoothCommand } from '../shared/ipc.js';
let lighting: Socket | undefined,
  radio: Socket | undefined,
  proc: ChildProcessWithoutNullStreams | undefined;
let lightDest = '';
export function endLights() {
  lighting?.destroy();
  lighting = undefined;
}
export function endStream() {
  radio?.destroy();
  radio = undefined;
  const p = proc;
  proc = undefined;
  if (p) {
    p.stdin.end();
    setTimeout(() => {
      if (p.exitCode === null) p.kill();
    }, 2000).unref();
  }
}
function connect(host: string, port: number) {
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('Choose a valid host and TCP port');
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection({ host, port }, () => {
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once('error', reject);
    socket.setTimeout(5000, () => socket.destroy(Error('Connection timed out')));
  });
}
export async function liveOutput(
  c: Extract<BoothCommand, { op: 'radio' | 'stream' | 'chunk' | 'os2l' }>,
) {
  if (c.op === 'os2l') {
    const dest = c.host + ':' + c.port;
    if (!lighting || lighting.destroyed || lightDest !== dest) {
      endLights();
      lighting = await connect(c.host, c.port);
      lightDest = dest;
      lighting.on('error', endLights);
      lighting.resume();
    }
    lighting.write(
      JSON.stringify({ evt: 'beat', change: c.change, pos: c.pos, bpm: c.bpm }) + '\n',
    );
    return 'Beat sent';
  }
  if (c.op === 'chunk') {
    if (!proc || proc.stdin.destroyed)
      throw Error('Encoder stopped. Check FFmpeg and destination.');
    if (c.data.byteLength > 16e6 || proc.stdin.writableLength > 8e6) {
      endStream();
      throw Error('Streaming destination too slow');
    }
    proc.stdin.write(new Uint8Array(c.data));
    return '';
  }
  endStream();
  let args: string[];
  if (c.op === 'radio') {
    if (!c.password || /[\r\n]/.test(c.password)) throw Error('Invalid source password');
    const s = await connect(c.host, c.port);
    try {
      await new Promise<void>((resolve, reject) => {
        let response = '';
        const timer = setTimeout(() => {
          s.destroy();
          reject(Error('Source timed out'));
        }, 6000);
        const finish = () => clearTimeout(timer);
        s.on('error', reject);
        s.once('close', () => {
          finish();
          reject(Error('Source closed'));
        });
        function receive(chunk: Buffer) {
          response += chunk.toString();
          if (!response.includes('\n') && response.length < 1024) return;
          finish();
          s.off('data', receive);
          if (!response.startsWith('OK2')) reject(Error('Source login failed'));
          else resolve();
        }
        s.on('data', receive);
        s.write(c.password + '\r\n');
      });
    } catch (e) {
      s.destroy();
      throw e;
    }
    s.write('icy-name:MochaMix\r\nicy-br:192\r\nicy-pub:0\r\ncontent-type:audio/mpeg\r\n\r\n');
    radio = s;
    s.on('close', () => {
      if (radio === s) endStream();
    });
    args = ['-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1'];
  } else {
    const dest = new URL(c.url);
    if (!['rtmp:', 'rtmps:'].includes(dest.protocol)) throw Error('Enter an RTMP or RTMPS URL');
    args = [
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '60',
      '-c:a',
      'aac',
      '-f',
      'flv',
      dest.href,
    ];
  }
  const p = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'webm', '-i', 'pipe:0', ...args]);
  proc = p;
  const stop = () => {
    if (proc === p) endStream();
  };
  p.on('error', stop);
  p.stdin.on('error', stop);
  p.on('exit', stop);
  p.stderr.resume();
  if (radio) p.stdout.pipe(radio);
  else p.stdout.resume();
  await new Promise<void>((resolve, reject) => {
    p.once('spawn', resolve);
    p.once('error', () => reject(Error('FFmpeg unavailable')));
  });
  return 'Encoder started';
}
