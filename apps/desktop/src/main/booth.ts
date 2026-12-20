import { liveOutput, endLights, endStream } from './live-output.js';
import { external, detach, adopt } from './external.js';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dialog } from 'electron';
import type { LibraryDb } from '@dj/db';
import type { BoothCommand } from '../shared/ipc.js';
import { prepared } from './drive-library.js';
import { writePlayer, backup } from './player-usb.js';

let server: Server | undefined,
  url = '',
  playing = '';
const requests: string[] = [];
export function closeBooth() {
  server?.close();
  server?.closeAllConnections();
  server = undefined;
  requests.length = 0;
  playing = '';
  url = '';
}
async function start() {
  if (server) return url;
  const ip = Object.values(networkInterfaces())
    .flat()
    .find((x) => x?.family === 'IPv4' && !x.internal)?.address;
  if (!ip) throw Error('Connect to a local network first');
  const path = '/' + randomBytes(14).toString('hex'),
    last = new Map<string, number>();
  const srv = createServer({ requestTimeout: 10000 }, (req, res) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    if (req.url !== path) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET') {
      res.end(
        '<meta name=viewport content="width=device-width, initial-scale=1"><h2>MochaMix</h2>' +
          playing.replace(/[<>&]/g, '') +
          '<form method=post><input required name=q maxlength=120 placeholder="Artist or title"><button>Request</button></form>',
      );
      return;
    }
    const addr = req.socket.remoteAddress || '';
    if (
      req.method !== 'POST' ||
      requests.length >= 100 ||
      Date.now() - (last.get(addr) || 0) < 15000
    ) {
      res.writeHead(429).end('Try later');
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 2048) req.destroy();
    });
    req.on('end', () => {
      const q = new URLSearchParams(body).get('q')?.trim().slice(0, 120);
      if (q && server === srv) {
        requests.push(q);
        last.set(addr, Date.now());
      }
      res.writeHead(303, { Location: path }).end();
    });
  });
  server = srv;
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, ip, resolve);
  }).catch((e) => {
    closeBooth();
    throw e;
  });
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw Error('Server unavailable');
  return (url = 'http://' + ip + ':' + addr.port + path);
}
export function packet(op: 'osc' | 'lights', values: number[]) {
  if (op === 'lights') {
    const b = Buffer.alloc(530);
    b.write('Art-Net');
    b.writeUInt16LE(0x5000, 8);
    b.writeUInt16BE(14, 10);
    b.writeUInt16BE(512, 16);
    values.slice(0, 512).forEach((v, i) => (b[18 + i] = Math.max(0, Math.min(v, 255))));
    return b;
  }
  const b = Buffer.alloc(32);
  b.write('/mochamix');
  b.write(',fff', 12);
  for (let i = 0; i < 3; i++) b.writeFloatBE(values[i] || 0, 20 + 4 * i);
  return b;
}
async function folder(title: string) {
  return (await dialog.showOpenDialog({ title, properties: ['openDirectory', 'createDirectory'] }))
    .filePaths[0];
}
export async function booth(db: LibraryDb, c: BoothCommand): Promise<string> {
  switch (c.op) {
    case 'endLights':
      endLights();
      return '';
    case 'endStream':
      endStream();
      return '';
    case 'chunk':
    case 'stream':
    case 'radio':
    case 'os2l':
      return liveOutput(c);
    case 'browse':
    case 'refresh':
      return external(c.op === 'browse');
    case 'detach':
      detach();
      return '';
    case 'adopt':
      return adopt(db, c.indices, c.rate);
    case 'export': {
      const rows = c.ids.map((id) => prepared(db, id, c.rate));
      const dest = await folder('Export to EMPTY USB root or empty staging folder');
      if (!dest) return 'Cancelled';
      await writePlayer(dest, rows);
      return 'Verified ' + rows.length + ' tracks';
    }
    case 'backup':
    case 'restore': {
      const src = await folder(c.op + ' from folder containing PIONEER and Contents');
      if (!src) return 'Cancelled';
      const dest = await folder('Copy into EMPTY destination');
      if (!dest) return 'Cancelled';
      await backup(src, dest);
      return 'Copied PIONEER and Contents';
    }
    case 'identify': {
      const t = db.getTrack(c.id);
      if (!t || !c.key) throw Error('Choose a local track and enter your AcoustID client key');
      const { stdout } = await promisify(execFile)('ffmpeg', [
        '-nostdin',
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        t.location,
        '-t',
        '120',
        '-f',
        'chromaprint',
        'pipe:1',
      ]);
      const r = await fetch('https://api.acoustid.org/v2/lookup', {
        method: 'POST',
        body: new URLSearchParams({
          client: c.key,
          duration: String(Math.round(t.duration || 0)),
          fingerprint: stdout.trim(),
          meta: 'recordings releasegroups',
        }),
        signal: AbortSignal.timeout(15000),
      });
      const best = (
          (await r.json()) as {
            results?: {
              score: number;
              recordings?: {
                title: string;
                releasegroups?: { title: string }[];
                artists?: { name: string }[];
              }[];
            }[];
          }
        ).results?.[0],
        song = best?.recordings?.[0];
      if (!song) throw Error('No match. Check fingerprint, client key and duration.');
      return JSON.stringify({
        title: song.title,
        album: song.releasegroups?.[0]?.title,
        artist: song.artists?.map((a: { name: string }) => a.name).join(', '),
        score: best.score,
      });
    }
    case 'start':
      return start();
    case 'stop':
      closeBooth();
      return '';
    case 'requests':
      return JSON.stringify(requests.splice(0));
    case 'broadcast':
      playing = c.title.slice(0, 250);
      return url;
    case 'osc':
    case 'lights': {
      if (!isIPv4(c.host) || !Number.isInteger(c.port) || c.port < 1 || c.port > 65535)
        throw Error('Invalid UDP destination');
      const socket = createSocket('udp4');
      try {
        await new Promise<void>((ok, fail) => {
          socket.once('error', fail);
          socket.send(packet(c.op, c.values), c.port, c.host, (e) => (e ? fail(e) : ok()));
        });
      } finally {
        socket.close();
      }
      return 'Sent';
    }
  }
}
