/**
 * WAV → AAC-in-MP4 encoder. The stem-mp4 muxer wants PRE-ENCODED single-track AAC
 * (.m4a) per stem, so we encode each PCM stem here. ffmpeg-core's exec() is a
 * BLOCKING wasm call, so it runs in a Web Worker (vendor/aacWorker.js) driven over
 * rawr (JSON-RPC). ffmpeg-core itself loads at runtime from /webgpu-assets/. Ported
 * from loukai aacEncoder.
 *
 * Renderer-only (Worker + same-origin asset server).
 */

import rawr from 'rawr';
// rawr's worker transport ships as untyped JS.
import { dom as domTransport } from 'rawr/transports/worker';

interface RawrPeer {
  methods: {
    encode: (bytes: Uint8Array, bitrate: number) => Promise<Uint8Array>;
    decode: (
      bytes: Uint8Array,
      name: string,
    ) => Promise<{ left: ArrayBuffer; right: ArrayBuffer; frames: number; sampleRate: number }>;
    transcode: (bytes: Uint8Array, format: string) => Promise<Uint8Array>;
    retag: (bytes: Uint8Array, ext: string, tags: Record<string, string>) => Promise<Uint8Array>;
  };
}

interface Slot {
  worker: Worker;
  peer: RawrPeer;
  busy: number;
}

// A small POOL of ffmpeg workers so the 5 encodes per stem job (mixdown + 4
// stems) run concurrently instead of pinning one core 5× as long. Each worker
// costs one core while encoding plus its own ffmpeg heap, so the default stays
// modest and scales with the machine. Workers spawn lazily, up to the cap.
const slots: Slot[] = [];
let poolCap = defaultPoolSize();

function defaultPoolSize(): number {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  return Math.min(5, Math.max(2, Math.floor(cores / 4)));
}

/** Override the encode-worker pool size (1..8). Call before the first encode. */
export function configureAacEncoder(opts: { poolSize?: number }): void {
  if (opts.poolSize !== undefined) poolCap = Math.min(8, Math.max(1, Math.floor(opts.poolSize)));
}

/** Current encode concurrency cap (generateStems sizes its job limiter to this). */
export function aacPoolSize(): number {
  return poolCap;
}

function getSlot(): Slot {
  // An idle worker first; else grow the pool; else the least-busy one (ffmpeg's
  // exec() blocks its worker thread, so queued requests serialize there anyway).
  const idle = slots.find((s) => s.busy === 0);
  if (idle) return idle;
  if (slots.length < poolCap) {
    // The worker is a same-origin module worker bundled by Vite from this package.
    const worker = new Worker(new URL('./vendor/aacWorker.js', import.meta.url), { type: 'module' });
    // Generous timeout: the first call also fetches + instantiates the ~32MB core.
    const peer = rawr({ transport: domTransport(worker), timeout: 120000 }) as unknown as RawrPeer;
    const slot: Slot = { worker, peer, busy: 0 };
    slots.push(slot);
    return slot;
  }
  return slots.reduce((a, b) => (b.busy < a.busy ? b : a));
}

async function withSlot<T>(fn: (peer: RawrPeer) => Promise<T>): Promise<T> {
  const slot = getSlot();
  slot.busy++;
  try {
    return await fn(slot.peer);
  } finally {
    slot.busy--;
  }
}

/**
 * Encode a WAV (PCM) input to a single-track AAC-in-MP4 (.m4a) Uint8Array.
 */
export async function encodeWavToAac(
  wav: Blob | Uint8Array | ArrayBuffer,
  bitrate = 192000,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  if (wav instanceof Uint8Array) bytes = wav;
  else if (wav instanceof ArrayBuffer) bytes = new Uint8Array(wav);
  else bytes = new Uint8Array(await wav.arrayBuffer());

  const result = await withSlot((peer) => peer.methods.encode(bytes, bitrate));
  return result instanceof Uint8Array ? result : new Uint8Array(result);
}

/**
 * Decode an audio FILE (mp3/m4a/flac/ogg/wav/…) to stereo Float32 PCM at
 * 44.1kHz on the ffmpeg worker - same cached core as the encoder, entirely off
 * whatever thread calls this. ffmpeg resamples and up/downmixes in one pass.
 */
export async function decodeFileToStereo44k(
  fileBytes: ArrayBuffer | Uint8Array,
  name: string,
): Promise<{ left: Float32Array; right: Float32Array; sampleRate: number }> {
  const bytes = fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes);
  const r = await withSlot((peer) => peer.methods.decode(bytes, name));
  return { left: new Float32Array(r.left), right: new Float32Array(r.right), sampleRate: r.sampleRate };
}

export type RecordingFormat = 'flac' | 'mp3' | 'm4a' | 'ogg';

/** Transcode a WAV recording to FLAC / MP3 320k / AAC 256k (.m4a) / Opus (.ogg). */
export async function transcodeWav(wav: ArrayBuffer | Uint8Array, format: RecordingFormat): Promise<Uint8Array> {
  const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
  const r = await withSlot((peer) => peer.methods.transcode(bytes, format));
  return r instanceof Uint8Array ? r : new Uint8Array(r);
}

/** Rewrite an audio file's tags without re-encoding (ffmpeg stream copy). */
export async function retagAudio(bytes: ArrayBuffer | Uint8Array, ext: string, tags: Record<string, string>): Promise<Uint8Array> {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const r = await withSlot((peer) => peer.methods.retag(b, ext, tags));
  return r instanceof Uint8Array ? r : new Uint8Array(r);
}

/** Tear down all encode workers. */
export function disposeAacEncoder(): void {
  for (const s of slots) s.worker.terminate();
  slots.length = 0;
}

/** ffmpeg's native aac encoder priming delay (samples). Passed to the muxer. */
export const FFMPEG_AAC_ENCODER_DELAY = 1024;
