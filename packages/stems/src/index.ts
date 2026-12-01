/**
 * @dj/stems - generate a NI-Stems .stem.mp4 from stereo audio, fully in the browser.
 *
 * Pipeline (the headline differentiator - we GENERATE stems, Mixxx only plays them):
 *   stereo PCM
 *     → separateStems()  WebGPU Demucs → { drums, bass, other, vocals }
 *     → encodeWav() per stem + the original mix
 *     → encodeWavToAac() per stem (ffmpeg-wasm worker)
 *     → StemMp4Writer.write()  → .stem.mp4 (mixdown + 4 stems + NI-Stems metadata)
 *
 * The result is a self-contained file with 4 independently-addressable stems for
 * live mashups (vocals of one track over another's instrumental). Renderer-only;
 * requires WebGPU + the same-origin /webgpu-assets server.
 */

import { StemMp4Writer, STEM_NAMES, type StemName } from '@dj/stem-mp4';
import { separateStems, detectWebGpu, type SeparateOpts, type SeparatedStems } from './separate.js';
import { encodeWav } from './encode-wav.js';
import {
  encodeWavToAac,
  decodeFileToStereo44k,
  configureAacEncoder,
  aacPoolSize,
  FFMPEG_AAC_ENCODER_DELAY,
  disposeAacEncoder,
  transcodeWav,
  retagAudio,
  type RecordingFormat,
} from './aac-encoder.js';

export {
  separateStems,
  detectWebGpu,
  encodeWav,
  encodeWavToAac,
  decodeFileToStereo44k,
  configureAacEncoder,
  disposeAacEncoder,
  transcodeWav,
  retagAudio,
};
export type { SeparatedStems, StemName, RecordingFormat };

/** Minimal concurrency limiter (p-limit shape) for the parallel encode stage. */
function makeLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

export interface GenerateProgress {
  /** Coarse stage label. 'downloading' = one-time model fetch before the first separation. */
  phase: 'downloading' | 'decoding' | 'separating' | 'encoding' | 'muxing' | 'done';
  /** Overall 0..1. */
  progress: number;
  log?: string;
}

export interface GenerateOpts {
  model?: SeparateOpts['model'];
  assetBase?: string;
  /** Track tags written into the .stem.mp4. */
  metadata?: { title?: string; artist?: string; album?: string; bpm?: number; key?: string };
  onProgress?: (p: GenerateProgress) => void;
  /** A deck is audibly playing: pace the GPU + soften the encode burst. */
  gentle?: boolean;
}

// Separation is the long pole; encode/mux are quick. Map to an overall bar.
const SEPARATE_SHARE = 0.85;

/**
 * Generate a .stem.mp4 (bytes) from stereo audio. The 4 stems are tagged with
 * NI-Stems metadata so they stay individually controllable on playback.
 */
export async function generateStems(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  opts: GenerateOpts = {},
): Promise<Uint8Array> {
  const emit = (p: GenerateProgress) => opts.onProgress?.(p);
  const log = (msg: string) => emit({ phase: 'separating', progress: 0, log: msg });

  // 1) WebGPU separation (drums/bass/other/vocals).
  emit({ phase: 'separating', progress: 0.02, log: 'starting separation' });
  const stems: SeparatedStems = await separateStems(left, right, {
    model: opts.model,
    assetBase: opts.assetBase,
    sampleRate,
    gentle: opts.gentle,
    onLog: log,
    onProgress: (per) => {
      // average the per-stem fractions into the separation share of the bar
      const vals = STEM_NAMES.map((s) => per[s] ?? 0);
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      emit({ phase: 'separating', progress: avg * SEPARATE_SHARE });
    },
  });

  // 2) Encode the mix + each stem: Float32 → WAV → AAC-in-MP4, CONCURRENTLY on
  // the ffmpeg worker pool (sequential encoding pinned one core 5× as long).
  // The WAV is built inside each limited task so at most poolSize intermediate
  // WAVs are alive at once.
  emit({
    phase: 'encoding',
    progress: SEPARATE_SHARE,
    log: `encoding stems to AAC (${aacPoolSize()} parallel)`,
  });
  const limit = makeLimiter(opts.gentle ? Math.min(2, aacPoolSize()) : aacPoolSize());
  const totalEncodes = 1 + STEM_NAMES.length;
  let encoded = 0;
  const encodeOne = (l: Float32Array, r: Float32Array) =>
    limit(async () => {
      const aac = await encodeWavToAac(encodeWav(l, r, sampleRate));
      encoded++;
      emit({
        phase: 'encoding',
        progress: SEPARATE_SHARE + (encoded / totalEncodes) * (0.97 - SEPARATE_SHARE),
      });
      return aac;
    });
  const [mixdownAac, ...stemAacList] = await Promise.all([
    encodeOne(left, right),
    ...STEM_NAMES.map((name) => encodeOne(stems[name].left, stems[name].right)),
  ]);
  const stemsAac: Record<string, Uint8Array> = {};
  STEM_NAMES.forEach((name, i) => {
    stemsAac[name] = stemAacList[i]!;
  });

  // 3) Mux the NI-Stems .stem.mp4 (mixdown enabled; 4 stems addressable).
  emit({ phase: 'muxing', progress: 0.98, log: 'muxing .stem.mp4' });
  const res = await StemMp4Writer.write({
    mixdownAac,
    stemsAac,
    profile: 'STEMS-4',
    encoderDelaySamples: FFMPEG_AAC_ENCODER_DELAY,
    sampleRate,
    metadata: opts.metadata,
  });

  emit({ phase: 'done', progress: 1, log: 'stems ready' });
  return res.data;
}

/**
 * Generate a .stem.mp4 straight from ENCODED file bytes (mp3/m4a/flac/…):
 * decode happens on the ffmpeg worker at 44.1k (the model's training rate), so
 * nothing in the whole pipeline - decode, separation, encode, mux - runs on the
 * caller's thread.
 */
export async function generateStemsFromFile(
  fileBytes: ArrayBuffer | Uint8Array,
  fileName: string,
  opts: GenerateOpts = {},
): Promise<Uint8Array> {
  opts.onProgress?.({
    phase: 'decoding',
    progress: 0.01,
    log: `decoding ${fileName} (ffmpeg, off-thread, 44.1k)`,
  });
  const { left, right, sampleRate } = await decodeFileToStereo44k(fileBytes, fileName);
  if (left.length === 0) throw new Error(`decode produced no audio for ${fileName}`);
  return generateStems(left, right, sampleRate, opts);
}
export { transcribeLyricsInWorker } from './lyrics-client.js';
export { DEFAULT_LYRICS_MODEL, type TranscribeOpts, type TranscribedLine } from './transcribe.js';
