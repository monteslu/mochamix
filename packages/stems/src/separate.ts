import {progressive} from './progressive.js'
/**
 * WebGPU Demucs stem separation. Loads onnxruntime-web from the same-origin
 * /webgpu-assets/ server (it fetches its own .wasm at runtime) and runs the
 * VENDORED demucs runner (src/vendor/demucs, based on demucs-web, MIT) with
 * htdemucs (single model, fast) - or the htdemucs_ft 4-model ensemble when
 * available - to split stereo audio into 4 stems (drums, bass, other, vocals).
 * WebGPU is REQUIRED (no CPU fallback; we own the runtime - see
 * 10-electron-feasibility §0a). Ported from loukai createKaraoke separation +
 * creatorLibs.
 *
 * The ONNX graph runs on the WebGPU EP except the 16 normalization-prologue
 * nodes pinned to CPU (FP16_CPU_NODES below - required for the fp16 graph).
 * The CPU work during separation is the runner's pre/post DSP
 * (STFT/iSTFT/overlap-add), which the vendored runner overlaps with GPU
 * inference.
 *
 * Renderer-only.
 */

import type { StemName } from '@dj/stem-mp4';
import { DemucsProcessor, type DemucsProcessorOptions, type ModelChain } from './vendor/demucs/index.js';

/** One stem's stereo PCM. */
export interface StemChannels {
  left: Float32Array;
  right: Float32Array;
}
export type SeparatedStems = Record<StemName, StemChannels>;

export interface SeparateOpts {
  live?:SharedArrayBuffer;
  /** 'htdemucs' (single, fast) | 'htdemucs_ft' (4-model ensemble, best). */
  model?: 'htdemucs' | 'htdemucs_ft';
  /** Per-stem progress 0..1, keyed by stem name. */
  onProgress?: (p: Partial<Record<StemName, number>>) => void;
  onLog?: (msg: string) => void;
  /** Base path the WebGPU libs + models are served from. */
  assetBase?: string;
  /**
   * Sample rate of the provided audio. The model is trained at 44.1k - callers
   * should resample before separating; anything else degrades separation and is
   * warned about. Also keeps the realtime-factor math honest.
   */
  sampleRate?: number;
  /** Pace the GPU (~50% duty) so a playing deck's UI stays smooth. */
  gentle?: boolean;
}

const STEMS: StemName[] = ['drums', 'bass', 'other', 'vocals'];

/**
 * The mixed-precision model's fp16 graph NaNs out on the WebGPU EP unless the
 * input-normalization prologue (mean/std over the raw waveform) runs on CPU -
 * pin those 16 nodes by name (same set as loukai's ft_cpu_nodes.json; the first
 * 8 are the frequency branch, the _N-suffixed 8 the time branch). Requires the
 * DSP's input GPU buffers to carry COPY_SRC (see vendor/demucs/gpu-dsp.ts).
 */
const FP16_CPU_NODES = [
  '/ReduceMean', '/Sub', '/Pow', '/ReduceMean_1', '/Clip', '/Sqrt', '/Add', '/Div',
  '/ReduceMean_2', '/Sub_1', '/Pow_1', '/ReduceMean_3', '/Clip_1', '/Sqrt_1', '/Add_1', '/Div_1',
];

interface OrtModule {
  env: { wasm?: { wasmPaths?: string; numThreads?: number }; webgpu?: { powerPreference?: string } };
  InferenceSession: unknown;
  Tensor: unknown;
}

let libsCache: { ort: OrtModule } | null = null;

/** Has the browser a usable WebGPU adapter? */
export async function detectWebGpu(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(o?: unknown): Promise<unknown> } })
      .gpu;
    if (!gpu) return false;
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function loadLibs(base: string, onLog: (m: string) => void) {
  if (libsCache) return libsCache;
  onLog('loading WebGPU separation libs (same-origin) …');
  // Only onnxruntime-web loads from the asset server (it fetches its own .wasm);
  // the demucs runner is vendored (src/vendor/demucs) and bundled with us.
  const ort = (await import(/* @vite-ignore */ `${base}/ort.webgpu.bundle.min.mjs`)) as OrtModule;
  if (ort.env?.wasm) {
    ort.env.wasm.wasmPaths = `${base}/`;
    // The graph runs 100% on the WebGPU EP (verified via node placements), so ORT's
    // WASM threadpool has nothing heavy to do - keep it tiny. A big pool would only
    // burn cores idling/spinning under the GPU session.
    ort.env.wasm.numThreads = 2;
  }
  if (ort.env?.webgpu) ort.env.webgpu.powerPreference = 'high-performance';
  libsCache = { ort };
  return libsCache;
}

/**
 * Separate stereo audio into 4 stems on WebGPU. Throws if WebGPU is unavailable
 * (no fallback by design).
 */
export async function separateStems(
  left: Float32Array,
  right: Float32Array,
  opts: SeparateOpts = {},
): Promise<SeparatedStems> {
  const onLog = opts.onLog ?? (() => {});
  const onProgress = opts.onProgress ?? (() => {});
  const base = opts.assetBase ?? '/webgpu-assets';
  const modelBase = '/webgpu-models';

  // WebGPU is REQUIRED (no WASM/CPU fallback by design - a CPU run would also block
  // hard). Report the adapter so we can confirm we're truly on the GPU.
  const gpu = (navigator as unknown as { gpu?: GPU }).gpu;
  if (!gpu) {
    throw new Error('WebGPU unavailable - stem separation requires a WebGPU device.');
  }
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    throw new Error('WebGPU: no adapter - stem separation requires a working GPU.');
  }
  const info = adapter.info ?? ({} as GPUAdapterInfo);
  const adapterDesc = [info.vendor, info.architecture, info.device, info.description]
    .filter(Boolean)
    .join(' / ');
  onLog(`WebGPU adapter OK - ${adapterDesc || 'unknown'}`);

  const { ort } = await loadLibs(base, onLog);
  onLog(`onnxruntime-web loaded - wasm threads: ${ort.env?.wasm?.numThreads ?? '?'}`);

  const sampleRate = opts.sampleRate ?? 44100;
  if (sampleRate !== 44100) {
    onLog(
      `⚠️ input is ${sampleRate}Hz but htdemucs is trained at 44100Hz - separation quality ` +
        `degrades; resample before separating (the app decodes stems jobs at 44.1k).`,
    );
  }

  // Single htdemucs, mixed precision (fp16 with convs fp32, ~126MB total), split
  // into ~21 chained pieces (manifest + htdemucs_pNN.onnx). Same output as fp32
  // (per-stem corr >0.9998) and ~2.4x faster - and because each piece is a
  // ~10-30ms GPU submission instead of one monolithic ~100-200ms burst, a
  // playing deck's UI keeps its frame rate while stems generate (the entire
  // point: you generate the NEXT track during a live set). The ft ensemble is a
  // future upgrade behind the same interface.
  onLog('loading htdemucs model (mixed precision, chained) …');
  const fetchBuf = (name: string) =>
    fetch(`${modelBase}/${name}`).then((r) => {
      if (!r.ok) throw new Error(`model fetch ${name} ${r.status}`);
      return r.arrayBuffer();
    });
  const manifest = (await fetch(`${modelBase}/htdemucs_split_manifest.json`).then((r) => {
    if (!r.ok) throw new Error(`model manifest fetch ${r.status}`);
    return r.json();
  })) as { pieces: { file: string; inputs: string[]; outputs: string[] }[]; outputs: { freq: string; time: string } };
  const buffers = await Promise.all(manifest.pieces.map((p) => fetchBuf(p.file)));
  const chain: ModelChain = {
    pieces: manifest.pieces.map((p, i) => ({ buf: buffers[i]!, inputs: p.inputs, outputs: p.outputs })),
    outputs: manifest.outputs,
  };
  const proc = new DemucsProcessor({
    // OrtModule types the runtime module loosely; the processor only needs the
    // structural Tensor/InferenceSession surface.
    ort: ort as unknown as DemucsProcessorOptions['ort'],
    // webgpu ONLY - if the EP can't run, fail loudly rather than silently dropping
    // to WASM (a CPU run on the main thread is exactly what causes the stutter).
    sessionOptions: { executionProviders: [{ name: 'webgpu', forceCpuNodeNames: FP16_CPU_NODES }] },
    gentle: opts.gentle ?? false,
    onProgress: ({ progress }) => !opts.live &&
      onProgress(STEMS.reduce((a, s) => ({ ...a, [s]: progress || 0 }), {})),
    onLog: (phase, m) => onLog(`[demucs:${phase}] ${m}`),
  });
  await proc.loadModel(chain);
  // Try to confirm ORT actually bound the WebGPU EP (not a silent WASM fallback).
  // onnxruntime-web exposes a webgpu device on its env once a webgpu session inits;
  // if it's present we KNOW the GPU path is live. (demucs-web hides the session, so
  // this + the realtime factor below are our definitive signals.)
  const webgpuDevice = (ort.env as { webgpu?: { device?: unknown } }).webgpu?.device;
  onLog(`[stems] ort webgpu device after loadModel: ${webgpuDevice ? 'PRESENT' : 'absent'}`);

  onLog('separating - htdemucs …');
  const t0 = performance.now();
  const stems: SeparatedStems =opts.live?await progressive(left,right,sampleRate,opts.live,(l,r)=>proc.separate(l,r),progress=>onProgress(Object.fromEntries(STEMS.map(n=>[n,progress])))):await proc.separate(left, right);
  const sec = (performance.now() - t0) / 1000;
  const audioSec = left.length / sampleRate;
  const rtf = audioSec / sec; // >1 = faster than realtime

  // Definitive EP verdict. The session is webgpu-only (no wasm in the EP list), so the
  // DEVICE being present means the session bound WebGPU. But ORT can still run some
  // operators on CPU internally - only the speed proves end-to-end GPU work:
  //   - A real GPU run (esp. Apple/discrete) is comfortably FASTER than realtime.
  //   - A CPU/WASM-dominated run is at or BELOW realtime.
  // So: device present AND fast = confirmed GPU. Device present but SLOW = warn (likely
  // heavy per-op CPU fallback). No device = we never should reach here (would've thrown).
  const FAST = 1.5; // ×realtime threshold for "clearly GPU"
  let verdict: string;
  if (webgpuDevice && rtf >= FAST) {
    verdict = `✅ WebGPU CONFIRMED (device present, ${rtf.toFixed(2)}× realtime)`;
  } else if (webgpuDevice && rtf < FAST) {
    verdict =
      `⚠️ WebGPU device present but only ${rtf.toFixed(2)}× realtime - SLOW. Likely heavy ` +
      `per-operator CPU fallback inside ORT. Investigate (op support / model).`;
  } else {
    verdict = `❌ NO WebGPU device - ran on CPU/WASM (${rtf.toFixed(2)}× realtime). This should not happen.`;
  }
  onLog(`[stems] separation done in ${sec.toFixed(1)}s (${audioSec.toFixed(0)}s audio) → ${verdict}`);
  onProgress(STEMS.reduce((a, s) => ({ ...a, [s]: 1 }), {}));
  return stems;
}
