/**
 * GpuSeparator - the full-WebGPU demucs path. ORT's session is created with
 * GPU-buffer I/O: the model reads its two inputs from buffers our WGSL STFT
 * writes, and writes its two outputs into buffers our WGSL iSTFT/combine passes
 * consume. Nothing crosses to the CPU per segment except the raw sample upload
 * (~2.8MB) and command encoding; the finished stems read back once per track.
 *
 * Graph capture is attempted first (static shapes + external GPU I/O buffers
 * satisfy its requirements - replaying a captured command list cuts the per-run
 * dispatch overhead of all 1651 nodes); if the runtime refuses, the same
 * buffers run uncaptured.
 */

import { CONSTANTS } from './constants.js';
import { GpuStemsDsp, GPU_GEOMETRY } from './gpu-dsp.js';
import { segmentStarts } from './segments.js';
import type { StemOutputs } from './processor.js';

const { TRAINING_SAMPLES, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES, TRACKS } = CONSTANTS;
const { PLANE } = GPU_GEOMETRY;

/** Structural slice of onnxruntime-web's GPU-IO surface. */
interface GpuTensorLike {
  dispose?: () => void;
}
interface OrtGpuLike {
  Tensor: {
    fromGpuBuffer(
      buffer: GPUBuffer,
      options: { dataType: string; dims: readonly number[] },
    ): GpuTensorLike;
  };
  InferenceSession: {
    create(buf: ArrayBuffer, opts?: unknown): Promise<GpuSessionLike>;
  };
  env: { webgpu?: { device?: unknown } };
}
export interface GpuSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(
    feeds: Record<string, unknown>,
    fetches?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  release?: () => Promise<void>;
}

export interface GpuSeparatorOptions {
  ort: OrtGpuLike;
  sessionOptions?: Record<string, unknown>;
  onLog?: (phase: string, msg: string) => void;
  onProgress?: (p: { progress: number; currentSegment: number; totalSegments: number }) => void;
  /** ~50% GPU duty: idle after each segment for about as long as it took. */
  gentle?: boolean;
}

/**
 * A model split into sequential pieces (see tools: split_model_n.py). Chaining
 * short sessions instead of one monolithic run is what keeps a playing deck's
 * UI smooth: each piece is a ~10-30ms GPU submission, and in gentle mode the
 * queue drains between pieces so the compositor can interleave its frames.
 * Boundary tensors stay GPU-resident; only the usual final outputs land in the
 * pre-bound freq/time buffers.
 */
export interface ModelChain {
  pieces: { buf: ArrayBuffer; inputs: readonly string[]; outputs: readonly string[] }[];
  /** Names of the original graph outputs (freq = 5-dim x, time = 4-dim xt). */
  outputs: { freq: string; time: string };
}

interface ChainPiece {
  session: GpuSessionLike;
  inputs: readonly string[];
  outputs: readonly string[];
  /** Pre-bound fetches for final outputs (x/xt); null for boundary pieces. */
  fetches: Record<string, unknown> | null;
}

export class GpuSeparator {
  private ort: OrtGpuLike;
  private onLog: (phase: string, msg: string) => void;
  private onProgress: GpuSeparatorOptions['onProgress'];
  private extraSessionOptions: Record<string, unknown>;
  private gentle: boolean;

  session: GpuSessionLike | null = null;
  captured = false;
  private device!: GPUDevice;
  private dsp!: GpuStemsDsp;
  private freqBuf!: GPUBuffer;
  private timeBuf!: GPUBuffer;
  private feeds!: Record<string, unknown>;
  private fetches!: Record<string, unknown>;
  private modelBuffer!: ArrayBuffer;
  private baseSessionOptions!: Record<string, unknown>;
  private chain: ChainPiece[] | null = null;
  private chainOutputs: ModelChain['outputs'] | null = null;

  constructor(opts: GpuSeparatorOptions) {
    this.ort = opts.ort;
    this.onLog = opts.onLog ?? (() => {});
    this.onProgress = opts.onProgress;
    this.extraSessionOptions = opts.sessionOptions ?? {};
    this.gentle = opts.gentle ?? false;
  }

  /** Create the session(s), grab ORT's device, build the kernels. */
  async init(model: ArrayBuffer | ModelChain): Promise<void> {
    if (typeof ArrayBuffer !== 'undefined' && model instanceof ArrayBuffer) {
      await this.initMonolith(model);
    } else {
      await this.initChain(model as ModelChain);
    }
  }

  /**
   * Chained pieces: piece 0 gets the caller's session options (it holds the
   * CPU-pinned normalization prologue), the rest run plain webgpu. All
   * boundaries are gpu-buffer outputs consumed by name downstream; the pieces
   * producing the final freq/time outputs write into our pre-bound buffers.
   * No graph capture for chains (the win is many short submissions, capture
   * would glue them back together).
   */
  private async initChain(chain: ModelChain): Promise<void> {
    this.chainOutputs = chain.outputs;
    const finals = new Set([chain.outputs.freq, chain.outputs.time]);
    const pieces: ChainPiece[] = [];
    for (let i = 0; i < chain.pieces.length; i++) {
      const p = chain.pieces[i]!;
      const isFinal = p.outputs.some((o) => finals.has(o));
      if (isFinal && !p.outputs.every((o) => finals.has(o))) {
        throw new Error(`chain piece ${i} mixes final and boundary outputs`);
      }
      const opts = {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all',
        preferredOutputLocation: 'gpu-buffer',
        ...(i === 0 ? this.extraSessionOptions : {}),
      };
      const session = await this.ort.InferenceSession.create(p.buf, opts);
      pieces.push({ session, inputs: p.inputs, outputs: p.outputs, fetches: isFinal ? {} : null });
    }
    this.chain = pieces;
    this.session = pieces[0]!.session;
    this.captured = false;

    const device = this.ort.env.webgpu?.device as GPUDevice | undefined;
    if (!device) throw new Error('ORT exposed no WebGPU device after session init');
    this.device = device;
    this.dsp = new GpuStemsDsp(device);

    const outUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    this.freqBuf = device.createBuffer({ size: 16 * PLANE * 4, usage: outUsage, label: 'model-freq-out' });
    this.timeBuf = device.createBuffer({
      size: 8 * TRAINING_SAMPLES * 4,
      usage: outUsage,
      label: 'model-time-out',
    });
    this.buildChainIo();
    this.onLog('gpu', `full-GPU pipeline ready (chained: ${pieces.length} pieces)`);
  }

  private async initMonolith(modelBuffer: ArrayBuffer): Promise<void> {
    this.modelBuffer = modelBuffer;
    const base = {
      executionProviders: ['webgpu'],
      graphOptimizationLevel: 'all',
      preferredOutputLocation: 'gpu-buffer',
      ...this.extraSessionOptions,
    };
    this.baseSessionOptions = base;
    // Graph capture is OPT-IN (sessionOptions.enableGraphCapture: true): in ORT
    // 1.27 the capturing run succeeds but REPLAY re-creates an internal bind
    // group against a freed buffer and throws, so by default we run uncaptured
    // (the recovery below handles the opt-in case). Revisit on ORT upgrades -
    // with our external GPU I/O buffers the session is capture-ready.
    if (this.extraSessionOptions['enableGraphCapture'] === true) {
      try {
        this.session = await this.ort.InferenceSession.create(modelBuffer, {
          ...base,
          enableGraphCapture: true,
        });
        this.captured = true;
      } catch (e) {
        this.onLog('gpu', `graph capture unavailable (${String(e).slice(0, 200)}) - running uncaptured`);
      }
    }
    if (!this.session) {
      this.session = await this.ort.InferenceSession.create(modelBuffer, base);
      this.captured = false;
    }

    const device = this.ort.env.webgpu?.device as GPUDevice | undefined;
    if (!device) throw new Error('ORT exposed no WebGPU device after session init');
    this.device = device;
    this.dsp = new GpuStemsDsp(device);

    const outUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    this.freqBuf = device.createBuffer({ size: 16 * PLANE * 4, usage: outUsage, label: 'model-freq-out' });
    this.timeBuf = device.createBuffer({
      size: 8 * TRAINING_SAMPLES * 4,
      usage: outUsage,
      label: 'model-time-out',
    });

    this.buildIo();
    this.onLog('gpu', `full-GPU pipeline ready (graph capture: ${this.captured ? 'ON' : 'off'})`);
  }

  /** (Re)build the GPU-buffer tensors for the current session. Buffers are stable. */
  private buildIo(): void {
    const session = this.session!;
    const t = this.ort.Tensor;
    const waveTensor = t.fromGpuBuffer(this.dsp.waveformBuffer, {
      dataType: 'float32',
      dims: [1, 2, TRAINING_SAMPLES],
    });
    const specTensor = t.fromGpuBuffer(this.dsp.magSpecBuffer, {
      dataType: 'float32',
      dims: [1, 4, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES],
    });
    const freqTensor = t.fromGpuBuffer(this.freqBuf, {
      dataType: 'float32',
      dims: [1, 4, 4, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES],
    });
    const timeTensor = t.fromGpuBuffer(this.timeBuf, {
      dataType: 'float32',
      dims: [1, 4, 2, TRAINING_SAMPLES],
    });
    this.feeds = {
      [session.inputNames[0]!]: waveTensor,
      ...(session.inputNames.length > 1 ? { [session.inputNames[1]!]: specTensor } : {}),
    };
    // Model outputs: 5-dim = frequency branch, 4-dim = time branch (see
    // processor.ts). Map by the known htdemucs export names, positional fallback.
    const names = [...session.outputNames];
    const freqName = names.includes('output') ? 'output' : names[0]!;
    const timeName = names.includes('add_67') ? 'add_67' : names[1]!;
    this.fetches = { [freqName]: freqTensor, [timeName]: timeTensor };
  }

  /**
   * Chain I/O: the graph inputs (mix/mag) read the same DSP buffers as the
   * monolith path; the final freq/time outputs write the same pre-bound
   * buffers. Manifest tensor names are authoritative (mix, mag, x, xt).
   */
  private buildChainIo(): void {
    const t = this.ort.Tensor;
    const waveTensor = t.fromGpuBuffer(this.dsp.waveformBuffer, {
      dataType: 'float32',
      dims: [1, 2, TRAINING_SAMPLES],
    });
    const specTensor = t.fromGpuBuffer(this.dsp.magSpecBuffer, {
      dataType: 'float32',
      dims: [1, 4, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES],
    });
    const freqTensor = t.fromGpuBuffer(this.freqBuf, {
      dataType: 'float32',
      dims: [1, 4, 4, MODEL_SPEC_BINS, MODEL_SPEC_FRAMES],
    });
    const timeTensor = t.fromGpuBuffer(this.timeBuf, {
      dataType: 'float32',
      dims: [1, 4, 2, TRAINING_SAMPLES],
    });
    this.feeds = { mix: waveTensor, mag: specTensor };
    const { freq, time } = this.chainOutputs!;
    for (const piece of this.chain!) {
      if (!piece.fetches) continue;
      for (const o of piece.outputs) {
        piece.fetches[o] = o === freq ? freqTensor : o === time ? timeTensor : piece.fetches[o];
      }
    }
  }

  /**
   * Run one segment through the chained pieces. Boundary tensors stay on the
   * GPU and are disposed once the segment is done. In gentle mode the queue is
   * drained after every piece plus a tiny sleep - that per-piece gap (each
   * piece is ~10-30ms of GPU work) is what lets the compositor hit its vsync
   * while we separate; fast mode runs the pieces back to back.
   */
  private async runChain(): Promise<void> {
    const vals: Record<string, unknown> = { ...this.feeds };
    const boundary: GpuTensorLike[] = [];
    try {
      for (const piece of this.chain!) {
        const feeds: Record<string, unknown> = {};
        for (const nm of piece.inputs) {
          const v = vals[nm];
          if (!v) throw new Error(`chain: missing boundary tensor ${nm}`);
          feeds[nm] = v;
        }
        if (piece.fetches) {
          await piece.session.run(feeds, piece.fetches);
        } else {
          const res = await piece.session.run(feeds);
          for (const nm of piece.outputs) {
            vals[nm] = res[nm];
            boundary.push(res[nm] as GpuTensorLike);
          }
        }
        if (this.gentle) {
          await this.device.queue.onSubmittedWorkDone();
          await new Promise<void>((r) => setTimeout(r, 3));
        }
      }
    } finally {
      for (const b of boundary) {
        try {
          b.dispose?.();
        } catch {
          /* freed with the session */
        }
      }
    }
  }

  /** Release every session (chain or monolith). */
  async release(): Promise<void> {
    const sessions = this.chain ? this.chain.map((p) => p.session) : this.session ? [this.session] : [];
    this.chain = null;
    this.session = null;
    for (const s of sessions) await s.release?.().catch(() => {});
  }

  /**
   * ORT's WebGPU graph-capture REPLAY can fail on graphs this size even when
   * the capturing run succeeded (an internal bind group re-created against a
   * freed buffer). Recreate the session uncaptured - same device, so all our
   * buffers and bind groups stay valid - and carry on fully on the GPU.
   */
  private async recreateWithoutCapture(): Promise<void> {
    // Create the replacement FIRST: releasing the last WebGPU session tears down
    // ORT's device, and a fresh device can't touch our existing buffers.
    const old = this.session;
    this.session = await this.ort.InferenceSession.create(this.modelBuffer, this.baseSessionOptions);
    void old?.release?.().catch(() => {});
    this.captured = false;
    this.buildIo();
  }

  /** Read one whole-track accumulator back to the CPU. */
  private async readback(buf: GPUBuffer, floats: number): Promise<Float32Array> {
    const staging = this.device.createBuffer({
      size: floats * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(buf, 0, staging, 0, floats * 4);
    this.device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }

  async separate(left: Float32Array, right: Float32Array): Promise<StemOutputs> {
    const session = this.session;
    if (!session) throw new Error('GpuSeparator not initialized');
    const runModel = async (): Promise<void> => {
      if (this.chain) {
        await this.runChain();
        return;
      }
      try {
        await this.session!.run(this.feeds, this.fetches);
      } catch (e) {
        if (!this.captured) throw e;
        this.onLog(
          'gpu',
          `graph-capture replay failed (${String(e).slice(0, 160)}) - recreating session uncaptured`,
        );
        await this.recreateWithoutCapture();
        await this.session!.run(this.feeds, this.fetches);
      }
    };
    const totalSamples = left.length;
    const accBytes = totalSamples * 4;
    const limit = this.device.limits.maxStorageBufferBindingSize;
    if (accBytes > limit) {
      throw new Error(
        `track too long for the GPU path (${accBytes} > maxStorageBufferBindingSize ${limit})`,
      );
    }

    const starts = segmentStarts(totalSamples);
    const totalSegments = starts.length;
    const accUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
    const accs: GPUBuffer[][] = TRACKS.map((_, t) =>
      [0, 1].map((c) =>
        this.device.createBuffer({ size: accBytes, usage: accUsage, label: `acc-${t}-${c}` }),
      ),
    );
    const weights = this.device.createBuffer({ size: accBytes, usage: accUsage, label: 'weights' });
    const binds = this.dsp.makeTrackBinds(this.freqBuf, this.timeBuf, accs, weights);

    // Sub-segment tracks need zero-padded scratch; full segments upload views directly.
    const short = totalSamples < TRAINING_SAMPLES;
    const padL = short ? new Float32Array(TRAINING_SAMPLES) : null;
    const padR = short ? new Float32Array(TRAINING_SAMPLES) : null;

    try {
      for (let n = 0; n < totalSegments; n++) {
        const segT0 = Date.now();
        const start = starts[n]!;
        const segmentLength = Math.min(start + TRAINING_SAMPLES, totalSamples) - start;
        if (short) {
          padL!.set(left.subarray(start, start + segmentLength));
          padR!.set(right.subarray(start, start + segmentLength));
          this.dsp.writeSegment(padL!, padR!);
        } else {
          this.dsp.writeSegment(
            left.subarray(start, start + TRAINING_SAMPLES),
            right.subarray(start, start + TRAINING_SAMPLES),
          );
        }

        const pre = this.device.createCommandEncoder({ label: `stft-${n}` });
        this.dsp.encodeStft(pre, 0);
        this.dsp.encodeStft(pre, 1);
        this.device.queue.submit([pre.finish()]);

        await runModel();

        const post = this.device.createCommandEncoder({ label: `post-${n}` });
        this.dsp.encodePost(post, binds, {
          start,
          copyLen: segmentLength,
          segmentLength,
          totalSamples,
        });
        this.device.queue.submit([post.finish()]);

        this.onProgress?.({ progress: (n + 1) / totalSegments, currentSegment: n + 1, totalSegments });
        // Gentle pacing: give the compositor (and a playing deck's UI) the GPU
        // for about as long as this segment held it. A chained model already
        // drains + yields between its pieces, so its segment time includes those
        // gaps; pay a smaller between-segment sleep there or gentle double-pays.
        if (this.gentle && n + 1 < totalSegments) {
          const segMs = Date.now() - segT0;
          const sleep = this.chain ? Math.min(500, segMs / 2) : Math.min(1500, segMs);
          await new Promise<void>((r) => setTimeout(r, sleep));
        }
      }

      const norm = this.device.createCommandEncoder({ label: 'normalize' });
      for (const pair of accs) for (const acc of pair) this.dsp.encodeNormalize(norm, acc, weights, totalSamples);
      this.device.queue.submit([norm.finish()]);

      const out: Record<string, { left: Float32Array; right: Float32Array }> = {};
      for (let t = 0; t < TRACKS.length; t++) {
        out[TRACKS[t]!] = {
          left: await this.readback(accs[t]![0]!, totalSamples),
          right: await this.readback(accs[t]![1]!, totalSamples),
        };
      }
      return out as unknown as StemOutputs;
    } finally {
      for (const pair of accs) for (const acc of pair) acc.destroy();
      weights.destroy();
    }
  }
}
