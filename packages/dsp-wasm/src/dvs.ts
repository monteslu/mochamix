/**
 * WasmDvs: timecode vinyl / CD decoding (xwax's timecoder, as in Mixxx) for the audio
 * worklet. Synchronous instantiation from embedded bytes (no fetch in a worklet); one
 * module serves up to 4 decks. Per block: copy the deck's input into the WASM heap,
 * decode, then read pitch (platter speed ratio, signed) and position (ms, -1 = no fix).
 */

import { dvsWasmBase64 } from './generated/dvs-wasm.js';
import { base64ToBytes } from './base64.js';

/** Timecodes, in the order csrc/dvs.c knows them (Mixxx's names). */
export const TIMECODES = ['serato_2a', 'serato_2b', 'serato_cd', 'traktor_a', 'traktor_b', 'mixvibes_v2', 'mixvibes_7inch', 'pioneer_a', 'pioneer_b'] as const;
export type Timecode = (typeof TIMECODES)[number];

interface DvsExports {
  memory: WebAssembly.Memory;
  dvs_input(): number;
  dvs_init(deck: number, def: number, speed: number, sampleRate: number): number;
  dvs_stop(deck: number): void;
  dvs_submit(deck: number, frames: number): void;
  dvs_pitch(deck: number): number;
  dvs_position_ms(deck: number): number;
  _initialize?: () => void;
}

const MAX_FRAMES = 4096;

export class WasmDvs {
  private readonly x: DvsExports;
  private readonly inPtr: number;

  constructor() {
    let mem: WebAssembly.Memory | null = null;
    const instance = new WebAssembly.Instance(new WebAssembly.Module(base64ToBytes(dvsWasmBase64)), {
      env: { emscripten_notify_memory_growth: () => {} },
      // xwax logs to stderr while building its lookup table. Discard the text but report
      // every byte written: a write that returns 0 bytes makes the C runtime retry forever.
      wasi_snapshot_preview1: {
        fd_write: (_fd: number, iovs: number, count: number, written: number) => {
          const v = new DataView(mem!.buffer);
          let n = 0;
          for (let i = 0; i < count; i++) n += v.getUint32(iovs + i * 8 + 4, true);
          v.setUint32(written, n, true);
          return 0;
        },
        fd_close: () => 0,
        fd_seek: () => 0,
      },
    });
    mem = (instance.exports as unknown as DvsExports).memory;
    this.x = instance.exports as unknown as DvsExports;
    this.x._initialize?.();
    this.inPtr = this.x.dvs_input();
  }

  /** Start (or restart) a deck. speed: 1 = 33 1/3 RPM, 1.35 = 45. Returns false on failure. */
  init(deck: number, code: Timecode, speed: number, sampleRate: number): boolean {
    return this.x.dvs_init(deck, TIMECODES.indexOf(code), speed, sampleRate) === 0;
  }

  stop(deck: number): void {
    this.x.dvs_stop(deck);
  }

  /** Decode one block of the deck's stereo input. No allocation. */
  submit(deck: number, left: Float32Array, right: Float32Array, frames: number): void {
    for (let off = 0; off < frames; off += MAX_FRAMES) {
      const n = Math.min(MAX_FRAMES, frames - off);
      // views are re-taken per call: the heap can grow when a lookup table is built
      const heap = new Float32Array(this.x.memory.buffer, this.inPtr, n * 2);
      for (let i = 0; i < n; i++) {
        heap[2 * i] = left[off + i]!;
        heap[2 * i + 1] = right[off + i]!;
      }
      this.x.dvs_submit(deck, n);
    }
  }

  /** Platter speed ratio (1 = nominal, negative = backwards, ~0 = stopped). */
  pitch(deck: number): number {
    return this.x.dvs_pitch(deck);
  }

  /** Timecode position in ms from the start of the record, or -1 without a valid fix. */
  positionMs(deck: number): number {
    return this.x.dvs_position_ms(deck);
  }
}
