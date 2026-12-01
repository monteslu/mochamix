/** Run lyric transcription in a worker (see transcribe.ts). Buffers are copied then transferred. */

import rawr from 'rawr';
import { dom as domTransport } from 'rawr/transports/worker';
import type { TranscribeOpts, TranscribedLine } from './transcribe.js';

interface LyricsWorkerPeer {
  methods: { transcribe(l: ArrayBuffer, r: ArrayBuffer, sampleRate: number, opts: Omit<TranscribeOpts, 'onLog'>): Promise<TranscribedLine[]> };
  notifications: { onlog(cb: (m: string) => void): void };
}

export async function transcribeLyricsInWorker(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  opts: TranscribeOpts = {},
): Promise<TranscribedLine[]> {
  const worker = new Worker(new URL('./lyrics.worker.js', import.meta.url), { type: 'module' });
  const peer = rawr({ transport: domTransport(worker), timeout: 0 }) as unknown as LyricsWorkerPeer;
  if (opts.onLog) peer.notifications.onlog(opts.onLog);
  try {
    const { onLog: _omit, ...rest } = opts;
    return await peer.methods.transcribe(left.slice().buffer, right.slice().buffer, sampleRate, rest);
  } finally {
    worker.terminate();
  }
}
