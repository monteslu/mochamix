/**
 * Demucs runner: segment → STFT → ONNX (WebGPU) → mask/iSTFT → overlap-add.
 *
 * Based on demucs-web by timcsy (https://github.com/timcsy/demucs-web), MIT.
 * Vendored so we own the runner. The ONNX graph itself runs 100% on the
 * WebGPU EP (verified: all 1651 nodes on WebGpuExecutionProvider, zero Memcpy)
 * - the CPU cost of separation is THIS file's pre/post DSP, so it's what we
 * optimize. Changes over upstream:
 *
 *  - Fused post-processing: upstream materialized the model's frequency output
 *    into 4 track spectrograms (standaloneMask) and then re-padded them
 *    (standaloneIspec) - ~44 MB of intermediates and two full cache-hostile
 *    passes per segment. We build each channel's padded frame-major spectrum
 *    directly from the model output tensor and iSTFT it, one pass, no
 *    intermediates.
 *  - All per-segment scratch is preallocated once and reused; the model inputs
 *    are double-buffered so the next segment can be prepared while the GPU
 *    still owns the current one.
 *  - The GPU runs CONCURRENTLY with the CPU DSP: while segment N is in flight
 *    on the GPU we post-process segment N-1 and prepare segment N+1 (one run
 *    in flight at a time - ORT-web's asyncify runtime is not reentrant). The
 *    CPU work yields between chunks so ORT's own async continuations keep
 *    flowing.
 *  - The last segment is aligned to END at the final sample instead of
 *    starting on the stride grid: upstream's tail segment was up to ~97% zero
 *    padding - a whole wasted GPU+CPU run on most tracks.
 *  - Progress reflects the actual number of runs.
 */

import { WasmStemsDsp } from '@dj/dsp-wasm';
import { CONSTANTS } from './constants.js';
import { stft, istft, reflectPad, type Stft } from './fft.js';
import { segmentStarts } from './segments.js';
import { GpuSeparator, type ModelChain } from './gpu-separator.js';

export type { ModelChain } from './gpu-separator.js';

const { FFT_SIZE, HOP_SIZE, TRAINING_SAMPLES, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES, SEGMENT_OVERLAP, TRACKS } =
  CONSTANTS;

// Fixed STFT geometry for a TRAINING_SAMPLES segment (all lengths are static).
const STFT_PAD = Math.floor(HOP_SIZE / 2) * 3; // 1536
const STFT_LE = Math.ceil(TRAINING_SAMPLES / HOP_SIZE); // 336
const STFT_PAD_RIGHT = STFT_PAD + STFT_LE * HOP_SIZE - TRAINING_SAMPLES; // 1620
const STFT_INPUT_LEN = STFT_PAD + TRAINING_SAMPLES + STFT_PAD_RIGHT;
const CENTER_PAD = FFT_SIZE / 2; // 2048
const CENTERED_LEN = STFT_INPUT_LEN + 2 * CENTER_PAD;
// iSTFT geometry (matches upstream standaloneIspec).
const PADDED_BINS = MODEL_SPEC_BINS + 1; // 2049
const PADDED_FRAMES = MODEL_SPEC_FRAMES + 4; // 340
const ISTFT_LEN = (PADDED_FRAMES - 1) * HOP_SIZE + FFT_SIZE;
const ISTFT_OFFSET = CENTER_PAD + STFT_PAD;

export interface StemChannelPair {
  left: Float32Array;
  right: Float32Array;
}
export interface StemOutputs {
  drums: StemChannelPair;
  bass: StemChannelPair;
  other: StemChannelPair;
  vocals: StemChannelPair;
}

export interface DemucsProgress {
  progress: number;
  currentSegment: number;
  totalSegments: number;
}

/** Minimal structural view of onnxruntime-web (the caller passes the module in). */
interface TensorLike {
  data: Float32Array;
  dims: readonly number[];
}
interface SessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, TensorLike>>;
}
interface OrtLike {
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown;
  InferenceSession: { create(buf: ArrayBuffer, opts?: unknown): Promise<SessionLike> };
}

export interface DemucsProcessorOptions {
  ort: OrtLike;
  sessionOptions?: Record<string, unknown>;
  onProgress?: (p: DemucsProgress) => void;
  onLog?: (phase: string, msg: string) => void;
  /** Overlap GPU inference with CPU pre/post DSP (default true; CPU paths only). */
  pipeline?: boolean;
  /**
   * Pace the GPU: after each segment, idle for roughly the time the segment
   * took (~50% duty cycle). Halves separation speed but leaves the compositor
   * and any playing deck's UI smooth - a live DJ set beats a fast render.
   */
  gentle?: boolean;
  /**
   * DSP backend. 'webgpu' (default where a GPU exists) runs the ENTIRE
   * pipeline on the GPU - WGSL STFT/iSTFT, GPU-buffer model I/O, graph capture
   * when the runtime allows - and falls back to 'wasm' on any failure. 'wasm'
   * runs STFT/iSTFT in WASM+SIMD with only layout shuffles in JS. 'js' is the
   * pure-JS reference (tests/last resort).
   */
  dsp?: 'webgpu' | 'wasm' | 'js';
}

/**
 * STFT/iSTFT backend surface - WasmStemsDsp's shape. The returned views are
 * only valid until that backend method is next called with a larger geometry;
 * the runner consumes them immediately.
 */
interface DspBackend {
  stft(signal: Float32Array, fftSize: number, hop: number): {
    real: Float32Array;
    imag: Float32Array;
    numFrames: number;
    numBins: number;
  };
  ispecViews(numFrames: number, numBins: number): { real: Float32Array; imag: Float32Array };
  istft(numFrames: number, numBins: number, fftSize: number, hop: number, outLen: number): Float32Array;
}

/** Pure-JS backend (reference + fallback), same buffer-reuse contract as the WASM one. */
class JsStemsDsp implements DspBackend {
  private spec: Stft | undefined;
  private ispecReal = new Float32Array(0);
  private ispecImag = new Float32Array(0);
  private out = new Float32Array(0);

  stft(signal: Float32Array, fftSize: number, hop: number) {
    this.spec = stft(signal, fftSize, hop, this.spec);
    return this.spec;
  }

  ispecViews(numFrames: number, numBins: number) {
    const n = numFrames * numBins;
    if (this.ispecReal.length !== n) {
      this.ispecReal = new Float32Array(n);
      this.ispecImag = new Float32Array(n);
    }
    return { real: this.ispecReal, imag: this.ispecImag };
  }

  istft(numFrames: number, numBins: number, fftSize: number, hop: number, outLen: number) {
    if (this.out.length !== outLen) this.out = new Float32Array(outLen);
    return istft(this.ispecReal, this.ispecImag, numFrames, numBins, fftSize, hop, outLen, this.out);
  }
}

export { segmentStarts } from './segments.js';

/** Yield to the (worker) event loop so ORT's async GPU continuations can run. */
const yieldToLoop = (() => {
  if (typeof MessageChannel === 'undefined') {
    return () => new Promise<void>((r) => setTimeout(r, 0));
  }
  const channel = new MessageChannel();
  let pending: (() => void) | null = null;
  channel.port1.onmessage = () => {
    const r = pending;
    pending = null;
    r?.();
  };
  return () =>
    new Promise<void>((r) => {
      pending = r;
      channel.port2.postMessage(null);
    });
})();

/** Per-slot input scratch (double-buffered: one slot may be owned by the GPU). */
interface InputScratch {
  segLeft: Float32Array;
  segRight: Float32Array;
  stftInput: Float32Array;
  centered: Float32Array;
  spec: Stft | undefined;
  magSpec: Float32Array;
  waveform: Float32Array;
}

function makeInputScratch(): InputScratch {
  return {
    segLeft: new Float32Array(TRAINING_SAMPLES),
    segRight: new Float32Array(TRAINING_SAMPLES),
    stftInput: new Float32Array(STFT_INPUT_LEN),
    centered: new Float32Array(CENTERED_LEN),
    spec: undefined,
    magSpec: new Float32Array(4 * MODEL_SPEC_BINS * MODEL_SPEC_FRAMES),
    waveform: new Float32Array(2 * TRAINING_SAMPLES),
  };
}

export class DemucsProcessor {
  private ort: OrtLike;
  private sessionOptions: Record<string, unknown>;
  private onProgress: (p: DemucsProgress) => void;
  private onLog: (phase: string, msg: string) => void;
  private pipeline: boolean;
  private gentle: boolean;
  private dspMode: 'webgpu' | 'wasm' | 'js';
  private cpuDsp: DspBackend | null = null;
  private gpu: GpuSeparator | null = null;
  private modelBuffer: ArrayBuffer | null = null;
  session: SessionLike | null = null;

  private inputs: [InputScratch, InputScratch] | null = null;

  constructor(options: DemucsProcessorOptions) {
    this.ort = options.ort;
    this.sessionOptions = options.sessionOptions ?? {};
    this.onProgress = options.onProgress ?? (() => {});
    this.onLog = options.onLog ?? (() => {});
    this.pipeline = options.pipeline ?? true;
    this.gentle = options.gentle ?? false;
    const gpuAvailable = typeof navigator !== 'undefined' && Boolean((navigator as { gpu?: unknown }).gpu);
    this.dspMode = options.dsp ?? (gpuAvailable ? 'webgpu' : 'wasm');
  }

  private makeCpuDsp(): DspBackend {
    if (this.cpuDsp) return this.cpuDsp;
    if (this.dspMode === 'js') {
      this.cpuDsp = new JsStemsDsp();
    } else {
      try {
        this.cpuDsp = new WasmStemsDsp();
      } catch (e) {
        this.onLog('dsp', `WASM stems DSP unavailable (${String(e)}) - falling back to JS FFT`);
        this.cpuDsp = new JsStemsDsp();
      }
    }
    return this.cpuDsp;
  }

  private async loadCpuSession(modelBuffer: ArrayBuffer): Promise<SessionLike> {
    this.session = await this.ort.InferenceSession.create(modelBuffer, {
      executionProviders: ['webgpu'],
      graphOptimizationLevel: 'all',
      ...this.sessionOptions,
    });
    return this.session;
  }

  /**
   * Load either a single-file model (ArrayBuffer) or a chained split model
   * (ModelChain - see gpu-separator). The chain requires the full-GPU path;
   * there is deliberately no CPU/WASM fallback for it (short GPU submissions
   * are its entire reason to exist), so a chain on a machine without a working
   * WebGPU device fails loudly like the rest of the stems feature.
   */
  async loadModel(model: ArrayBuffer | ModelChain): Promise<SessionLike> {
    this.onLog('model', 'Loading model...');
    const isChain = !(typeof ArrayBuffer !== 'undefined' && model instanceof ArrayBuffer);
    this.modelBuffer = isChain ? null : (model as ArrayBuffer);
    // The full-GPU path only makes sense when the session itself targets the
    // webgpu EP (callers may explicitly request the wasm EP).
    const eps = this.sessionOptions['executionProviders'];
    const wantsWebGpuEp = !Array.isArray(eps) || eps.some((e) => e === 'webgpu' || (e as { name?: string })?.name === 'webgpu');
    if (this.dspMode === 'webgpu' && wantsWebGpuEp) {
      try {
        const gpu = new GpuSeparator({
          ort: this.ort as unknown as ConstructorParameters<typeof GpuSeparator>[0]['ort'],
          sessionOptions: this.sessionOptions,
          onLog: this.onLog,
          onProgress: this.onProgress,
          gentle: this.gentle,
        });
        await gpu.init(model);
        this.gpu = gpu;
        this.session = gpu.session as unknown as SessionLike;
        this.onLog('model', 'Model loaded successfully (full-GPU path)');
        return this.session;
      } catch (e) {
        if (isChain) throw e;
        this.onLog('gpu', `full-GPU path unavailable (${String(e).slice(0, 300)}) - using WASM DSP path`);
        this.gpu = null;
        this.dspMode = 'wasm';
      }
    }
    if (isChain) throw new Error('chained split model requires the WebGPU DSP path');
    const session = await this.loadCpuSession(model as ArrayBuffer);
    this.onLog('model', 'Model loaded successfully');
    return session;
  }

  /**
   * Build the model's two inputs for the segment starting at `start`, into
   * scratch slot `slot`. Returns the feeds for session.run.
   */
  private prepareSegment(
    left: Float32Array,
    right: Float32Array,
    start: number,
    slot: InputScratch,
    session: SessionLike,
  ): Record<string, unknown> {
    const end = Math.min(start + TRAINING_SAMPLES, left.length);
    const segmentLength = end - start;
    slot.segLeft.fill(0);
    slot.segRight.fill(0);
    slot.segLeft.set(left.subarray(start, start + segmentLength));
    slot.segRight.set(right.subarray(start, start + segmentLength));

    // Reflect-pad → center-pad → STFT (WASM), per channel, into reused buffers.
    const channelSpecToMag = (seg: Float32Array, channelBase: number) => {
      reflectPad(seg, STFT_PAD, STFT_PAD_RIGHT, slot.stftInput);
      reflectPad(slot.stftInput, CENTER_PAD, CENTER_PAD, slot.centered);
      const spec = this.dsp.stft(slot.centered, FFT_SIZE, HOP_SIZE);
      // Model layout: [channel][bin][frame], frame contiguous; drop 2 head/tail frames.
      const realBase = channelBase * MODEL_SPEC_BINS * MODEL_SPEC_FRAMES;
      const imagBase = (channelBase + 1) * MODEL_SPEC_BINS * MODEL_SPEC_FRAMES;
      for (let f = 0; f < MODEL_SPEC_FRAMES; f++) {
        const srcRow = (f + 2) * spec.numBins;
        for (let b = 0; b < MODEL_SPEC_BINS; b++) {
          slot.magSpec[realBase + b * MODEL_SPEC_FRAMES + f] = spec.real[srcRow + b]!;
          slot.magSpec[imagBase + b * MODEL_SPEC_FRAMES + f] = spec.imag[srcRow + b]!;
        }
      }
    };
    channelSpecToMag(slot.segLeft, 0);
    channelSpecToMag(slot.segRight, 2);

    slot.waveform.set(slot.segLeft, 0);
    slot.waveform.set(slot.segRight, TRAINING_SAMPLES);

    const feeds: Record<string, unknown> = {};
    feeds[session.inputNames[0]!] = new this.ort.Tensor('float32', slot.waveform, [1, 2, TRAINING_SAMPLES]);
    if (session.inputNames.length > 1) {
      feeds[session.inputNames[1]!] = new this.ort.Tensor('float32', slot.magSpec, [
        1,
        4,
        MODEL_SPEC_BINS,
        MODEL_SPEC_FRAMES,
      ]);
    }
    return feeds;
  }

  /**
   * iSTFT one channel of one track's frequency output, straight from the model
   * tensor (fused mask + ispec: no intermediate per-track spectrograms).
   * channelBase selects [t][channelBase]=real / [t][channelBase+1]=imag planes.
   */
  private freqChannelToTime(freqData: Float32Array, track: number, channelBase: number): Float32Array {
    const plane = MODEL_SPEC_BINS * MODEL_SPEC_FRAMES;
    const realBase = (track * 4 + channelBase) * plane;
    const imagBase = (track * 4 + channelBase + 1) * plane;
    const { real, imag } = this.dsp.ispecViews(PADDED_FRAMES, PADDED_BINS);
    real.fill(0);
    imag.fill(0);
    // Model output is [bin][frame] (frame contiguous); the iSTFT wants
    // frame-major rows. Write rows contiguously, gather-read across frames.
    for (let f = 0; f < MODEL_SPEC_FRAMES; f++) {
      const dstRow = (f + 2) * PADDED_BINS;
      for (let b = 0; b < MODEL_SPEC_BINS; b++) {
        real[dstRow + b] = freqData[realBase + b * MODEL_SPEC_FRAMES + f]!;
        imag[dstRow + b] = freqData[imagBase + b * MODEL_SPEC_FRAMES + f]!;
      }
    }
    return this.dsp.istft(PADDED_FRAMES, PADDED_BINS, FFT_SIZE, HOP_SIZE, ISTFT_LEN);
  }

  /** CPU-path DSP backend, created lazily (GPU path never touches it). */
  private get dsp(): DspBackend {
    return this.makeCpuDsp();
  }

  async separate(leftChannel: Float32Array, rightChannel: Float32Array): Promise<StemOutputs> {
    if (this.gpu) {
      try {
        return await this.gpu.separate(leftChannel, rightChannel);
      } catch (e) {
        // Track too long for the buffer limits, device lost, capture refused at
        // run time… whatever it was: log it and finish the job on the WASM path.
        this.onLog('gpu', `GPU separation failed (${String(e).slice(0, 300)}) - falling back to WASM DSP`);
        void this.gpu.release().catch(() => {});
        this.gpu = null;
        this.dspMode = 'wasm';
        if (!this.modelBuffer) throw e;
        await this.loadCpuSession(this.modelBuffer);
      }
    }
    const session = this.session;
    if (!session) throw new Error('Model not loaded. Call loadModel() first.');

    const totalSamples = leftChannel.length;
    const stride = Math.floor(TRAINING_SAMPLES * (1 - SEGMENT_OVERLAP));
    const starts = segmentStarts(totalSamples);
    const totalSegments = starts.length;

    const outputs: StemChannelPair[] = TRACKS.map(() => ({
      left: new Float32Array(totalSamples),
      right: new Float32Array(totalSamples),
    }));
    const weights = new Float32Array(totalSamples);
    if (!this.inputs) this.inputs = [makeInputScratch(), makeInputScratch()];

    // Cross-fade window for overlap-add (recomputed only when the length changes;
    // with the aligned tail every segment is full-length).
    let overlapWindow = new Float32Array(0);
    const getOverlapWindow = (segmentLength: number) => {
      if (overlapWindow.length === segmentLength) return overlapWindow;
      overlapWindow = new Float32Array(segmentLength);
      for (let i = 0; i < segmentLength; i++) {
        const fadeIn = Math.min(i / (stride * 0.5), 1);
        const fadeOut = Math.min((segmentLength - i) / (stride * 0.5), 1);
        overlapWindow[i] = Math.min(fadeIn, fadeOut);
      }
      return overlapWindow;
    };

    const postProcess = async (start: number, results: Record<string, TensorLike>) => {
      let timeData: Float32Array | null = null;
      let timeShape: readonly number[] | null = null;
      let freqData: Float32Array | null = null;
      for (const name of session.outputNames) {
        const tensor = results[name];
        if (!tensor) continue;
        if (tensor.dims.length === 4 && tensor.dims[2] === 2) {
          timeData = tensor.data;
          timeShape = tensor.dims;
        } else if (tensor.dims.length === 5 && tensor.dims[2] === 4) {
          freqData = tensor.data;
        }
      }
      if (!timeData || !timeShape) throw new Error('Could not find time-domain output tensor');

      const numChannels = timeShape[2]!;
      const samples = timeShape[3]!;
      const segmentLength = Math.min(start + TRAINING_SAMPLES, totalSamples) - start;
      const window = getOverlapWindow(segmentLength);
      const copyLen = Math.min(segmentLength, samples, totalSamples - start);

      for (let t = 0; t < TRACKS.length; t++) {
        const timeBase = t * numChannels * samples;
        const out = outputs[t]!;
        if (freqData) {
          // Fused: time branch + iSTFT'd frequency branch, accumulated with the
          // cross-fade window in one pass per channel.
          const freqLeft = this.freqChannelToTime(freqData, t, 0);
          for (let i = 0; i < copyLen; i++) {
            const v = timeData[timeBase + i]! + (freqLeft[ISTFT_OFFSET + i] ?? 0);
            out.left[start + i] = out.left[start + i]! + v * window[i]!;
          }
          const freqRight = this.freqChannelToTime(freqData, t, 2);
          for (let i = 0; i < copyLen; i++) {
            const v = timeData[timeBase + samples + i]! + (freqRight[ISTFT_OFFSET + i] ?? 0);
            out.right[start + i] = out.right[start + i]! + v * window[i]!;
          }
        } else {
          for (let i = 0; i < copyLen; i++) {
            out.left[start + i] = out.left[start + i]! + timeData[timeBase + i]! * window[i]!;
            out.right[start + i] = out.right[start + i]! + timeData[timeBase + samples + i]! * window[i]!;
          }
        }
        if (this.pipeline) await yieldToLoop();
      }
      for (let i = 0; i < copyLen; i++) {
        weights[start + i] = weights[start + i]! + window[i]!;
      }
    };

    // Gentle pacing: idle after each segment for about as long as it took
    // (~50% GPU duty), so the compositor and a playing deck's UI stay smooth.
    const pace = async (segMs: number) => {
      if (this.gentle && segMs > 0) await new Promise<void>((r) => setTimeout(r, Math.min(1500, segMs)));
    };

    if (this.pipeline && !this.gentle) {
      // One GPU run in flight while the CPU prepares the next segment and
      // post-processes the previous one.
      let feeds = this.prepareSegment(leftChannel, rightChannel, starts[0]!, this.inputs[0], session);
      let inFlight = session.run(feeds);
      for (let n = 0; n < totalSegments; n++) {
        if (n + 1 < totalSegments) {
          feeds = this.prepareSegment(
            leftChannel,
            rightChannel,
            starts[n + 1]!,
            this.inputs[(n + 1) % 2]!,
            session,
          );
          await yieldToLoop();
        }
        const results = await inFlight;
        if (n + 1 < totalSegments) inFlight = session.run(feeds);
        await postProcess(starts[n]!, results);
        this.onProgress({ progress: (n + 1) / totalSegments, currentSegment: n + 1, totalSegments });
      }
    } else {
      // Sequential path (also used for gentle mode - no pipelining, so the GPU
      // genuinely idles between segments instead of being fed ahead).
      for (let n = 0; n < totalSegments; n++) {
        const t0 = Date.now();
        const feeds = this.prepareSegment(leftChannel, rightChannel, starts[n]!, this.inputs[n % 2]!, session);
        const results = await session.run(feeds);
        await postProcess(starts[n]!, results);
        this.onProgress({ progress: (n + 1) / totalSegments, currentSegment: n + 1, totalSegments });
        if (n + 1 < totalSegments) await pace(Date.now() - t0);
      }
    }

    for (const out of outputs) {
      for (let i = 0; i < totalSamples; i++) {
        const w = weights[i]!;
        if (w > 0) {
          out.left[i] = out.left[i]! / w;
          out.right[i] = out.right[i]! / w;
        }
      }
    }

    return {
      drums: outputs[0]!,
      bass: outputs[1]!,
      other: outputs[2]!,
      vocals: outputs[3]!,
    };
  }
}
