/**
 * Live broadcasting to Icecast (Mixxx's Live Broadcasting). The renderer records the
 * master bus with MediaRecorder (WebM/Opus) and sends ~250 ms chunks; this side keeps an
 * HTTP PUT source connection open to the mount (Icecast >= 2.4 accepts PUT sources and
 * WebM), writes the chunks, and reconnects with backoff if the server drops. The WebM
 * header chunk is replayed on reconnect so listeners can decode the stream again.
 */

import http from 'node:http';
import https from 'node:https';

export interface BroadcastConfig {
  host: string;
  port: number;
  mount: string;
  user?: string;
  password: string;
  tls?: boolean;
  name?: string;
  description?: string;
  genre?: string;
  url?: string;
  public?: boolean;
  bitrateKbps?: number;
}

export type BroadcastStatus = 'off' | 'connecting' | 'live' | 'retrying' | 'failed';

export class Broadcaster {
  private req: http.ClientRequest | null = null;
  private header: Buffer | null = null;
  private cfg: BroadcastConfig | null = null;
  private status: BroadcastStatus = 'off';
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  bytesSent = 0;

  constructor(private readonly onStatus: (s: BroadcastStatus, detail?: string) => void) {}

  private set(s: BroadcastStatus, detail?: string): void {
    this.status = s;
    this.onStatus(s, detail);
  }

  start(cfg: BroadcastConfig): void {
    this.stop();
    this.cfg = cfg;
    this.retry = 0;
    this.header = null;
    this.connect();
  }

  private connect(): void {
    const cfg = this.cfg;
    if (!cfg) return;
    this.set(this.retry ? 'retrying' : 'connecting');
    const mount = cfg.mount.startsWith('/') ? cfg.mount : `/${cfg.mount}`;
    const auth = Buffer.from(`${cfg.user || 'source'}:${cfg.password}`).toString('base64');
    const lib = cfg.tls ? https : http;
    const req = lib.request({
      host: cfg.host,
      port: cfg.port,
      path: mount,
      method: 'PUT',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'audio/webm',
        'Transfer-Encoding': 'chunked',
        'Ice-Public': cfg.public ? '1' : '0',
        'Ice-Name': cfg.name || 'MochaMix live',
        'Ice-Description': cfg.description || 'Mixed live in MochaMix',
        'Ice-Genre': cfg.genre || '',
        'Ice-Url': cfg.url || '',
        'Ice-Audio-Info': `bitrate=${cfg.bitrateKbps ?? 160}`,
        'User-Agent': 'MochaMix',
      },
    });
    this.req = req;
    req.on('response', (res) => {
      // Icecast answers a PUT only when it refuses (auth, mount in use) or at the end.
      if ((res.statusCode ?? 500) >= 400) this.fail(`server refused: HTTP ${res.statusCode}`, res.statusCode === 401);
    });
    req.on('error', (e) => this.fail(e.message, false));
    req.on('close', () => {
      if (this.req === req && this.cfg) this.fail('connection closed', false);
    });
    // Icecast accepts the stream as soon as data flows; replay the WebM header first.
    if (this.header) req.write(this.header);
    this.set('live');
  }

  private fail(detail: string, fatal: boolean): void {
    this.req?.destroy();
    this.req = null;
    if (!this.cfg) return;
    if (fatal || this.retry >= 8) {
      this.set('failed', detail);
      this.cfg = null;
      return;
    }
    this.retry++;
    this.set('retrying', detail);
    this.retryTimer = setTimeout(() => this.connect(), Math.min(15000, 1000 * 2 ** (this.retry - 1)));
  }

  /** A MediaRecorder chunk; the first one (EBML header + tracks) is kept for reconnects. */
  write(chunk: Buffer): void {
    if (!this.header) this.header = chunk;
    if (this.req && this.status === 'live') {
      this.req.write(chunk);
      this.bytesSent += chunk.length;
      this.retry = 0;
    }
  }

  stop(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.cfg = null;
    const r = this.req;
    this.req = null;
    r?.end();
    if (this.status !== 'off') this.set('off');
  }

  getStatus(): BroadcastStatus {
    return this.status;
  }
}
