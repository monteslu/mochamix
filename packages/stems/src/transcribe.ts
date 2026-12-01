/**
 * Lyrics transcription: Whisper (transformers.js) over a track's VOCAL stem, words grouped
 * into lyric lines. The pipeline is loukai's (vendor/lyrics, same author): silence-aware
 * segmentation over voiced spans only, no_speech gating, anti-aliased 16 kHz downmix (the
 * dsp-wasm decimator), hallucination culls, then lines snapped to vocal energy.
 *
 * transformers.js, its ONNX runtime and the models load same-origin from /webgpu-assets
 * and /webgpu-models (downloaded once, cached by the app; Hugging Face model trees).
 * Run it in a worker (lyrics.worker.ts): it is long, and the UI must stay at frame rate.
 */

import { transcribeVocals } from './vendor/lyrics/transcribeVocals.js';
import { groupWordsIntoLines } from './vendor/lyrics/lines.js';
import { snapToVocalEnergy } from './vendor/lyrics/vocalSegmentation.js';

export interface TranscribeOpts {
  /** Hugging Face model id (onnx-community *_timestamped for word times). */
  model?: string;
  device?: 'webgpu' | 'wasm';
  /** preferred WebGPU dtype (falls back like loukai: mixed, fp16, q8) */
  dtype?: string;
  /** ISO code, or 'auto' to detect from the most-voiced 30 s */
  language?: string;
  onLog?: (m: string) => void;
}

export interface TranscribedLine {
  t: number;
  e: number;
  text: string;
  words?: Array<{ t: number; text: string }>;
}

/** Quality default (loukai's): large-v3-turbo, word timestamps, q4f16 on WebGPU. */
export const DEFAULT_LYRICS_MODEL = 'onnx-community/whisper-large-v3-turbo_timestamped';

type Tf = {
  env: { allowLocalModels: boolean; allowRemoteModels: boolean; remoteHost: string; remotePathTemplate: string; backends?: { onnx?: { wasm?: { wasmPaths?: string } } } };
  pipeline: (task: string, model: string, opts: object) => Promise<unknown>;
};

let tfPromise: Promise<Tf> | null = null;
function loadTf(): Promise<Tf> {
  const origin = (globalThis as unknown as { location: Location }).location.origin;
  tfPromise ??= (import(/* @vite-ignore */ `${origin}/webgpu-assets/transformers.min.js`) as Promise<Tf>).then((tf) => {
    tf.env.allowLocalModels = false;
    tf.env.allowRemoteModels = true;
    tf.env.remoteHost = `${origin}/webgpu-models/`;
    tf.env.remotePathTemplate = '{model}/resolve/{revision}/';
    if (tf.env.backends?.onnx?.wasm) tf.env.backends.onnx.wasm.wasmPaths = `${origin}/webgpu-assets/`;
    return tf;
  });
  return tfPromise;
}

const asrCache = new Map<string, unknown>();
async function loadAsr(tf: Tf, model: string, device: 'webgpu' | 'wasm', dtype: string, onLog: (m: string) => void): Promise<unknown> {
  const key = `${model}|${device}|${dtype}`;
  const hit = asrCache.get(key);
  if (hit) return hit;
  // not every onnx-community repo ships every dtype (loukai): try a chain
  const chain: unknown[] = device === 'webgpu' ? [dtype, { encoder_model: 'fp16', decoder_model_merged: dtype }, 'fp16', 'q8'] : ['q8'];
  let last: unknown;
  for (const d of chain) {
    try {
      onLog(`loading ${model} (${device}, ${typeof d === 'string' ? d : JSON.stringify(d)}); the first run downloads it`);
      const asr = await tf.pipeline('automatic-speech-recognition', model, { device, dtype: d });
      asrCache.set(key, asr);
      return asr;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`could not load ${model}: ${String((last as Error)?.message ?? last).slice(0, 160)}`);
}

export async function transcribeLyrics(
  vocals: { left: Float32Array; right: Float32Array },
  sampleRate: number,
  opts: TranscribeOpts = {},
): Promise<TranscribedLine[]> {
  const onLog = opts.onLog ?? (() => {});
  const device = opts.device ?? ('gpu' in navigator ? 'webgpu' : 'wasm');
  const tf = await loadTf();
  const asr = await loadAsr(tf, opts.model ?? DEFAULT_LYRICS_MODEL, device, opts.dtype ?? 'q4f16', onLog);
  const duration = vocals.left.length / sampleRate;
  const r = await transcribeVocals(
    { vocals, sampleRate, duration, asr, tf },
    { timestampMode: 'word', language: opts.language ?? 'auto', device },
    { onLog },
  );
  if (!r.words.length) return [];
  let lines = groupWordsIntoLines(r.words, { duration });
  lines = snapToVocalEnergy(lines, r.rms, { hopSec: r.hopSec, searchSec: 0.5, silentFrac: r.silentFrac });
  lines.sort((a, b) => a.start - b.start);
  // re-attach word times to each line for word-by-word display
  const words = r.words
    .map((w) => ({ t: w.timestamp?.[0] ?? w.start ?? NaN, text: w.text.trim() }))
    .filter((w) => Number.isFinite(w.t) && w.text)
    .sort((a, b) => a.t - b.t);
  return lines.map((l, i) => {
    const end = lines[i + 1]?.start ?? Infinity;
    const ws = words.filter((w) => w.t >= l.start - 0.25 && w.t < end - 0.05);
    return { t: l.start, e: l.end, text: l.text, ...(ws.length ? { words: ws } : {}) };
  });
}
