/**
 * WasmStemsDsp - demucs STFT/iSTFT in WASM+SIMD (KissFFT float), replacing the
 * JS FFT that was ~60% of stem-separation wall time. Instantiated synchronously
 * from embedded base64 bytes like the other modules.
 *
 * The module is built WITHOUT memory growth (fixed 32MB heap, peak live set
 * ~17MB), so heap views handed to the caller stay valid until the owning
 * buffer is re-allocated for a larger geometry - the stems runner writes its
 * tensor-layout transposes directly into these views (zero copy on the spec
 * side; only the audio samples cross the boundary by copy).
 */

import { stemsdspWasmBase64 } from './generated/stemsdsp-wasm.js';
import { base64ToBytes } from './base64.js';

interface StemsDspExports {
  memory: WebAssembly.Memory;
  malloc(bytes: number): number;
  free(ptr: number): void;
  stems_stft(
    signal: number,
    sigLen: number,
    fftSize: number,
    hop: number,
    outReal: number,
    outImag: number,
  ): number;
  stems_istft(
    specReal: number,
    specImag: number,
    numFrames: number,
    numBins: number,
    fftSize: number,
    hop: number,
    outLen: number,
    out: number,
  ): number;
  stems_downmix16k(
    left: number,
    right: number,
    n: number,
    rateNum: number,
    rateDen: number,
    out: number,
    outCap: number,
  ): number;
  _initialize?: () => void;
}

export interface StftViews {
  /** Frame-major (frame * numBins + bin) heap views - valid until the next stft() with a larger geometry. */
  real: Float32Array;
  imag: Float32Array;
  numFrames: number;
  numBins: number;
}

export class WasmStemsDsp {
  private readonly ex: StemsDspExports;

  private sigPtr = 0;
  private sigCap = 0;
  private stftRealPtr = 0;
  private stftImagPtr = 0;
  private stftCap = 0;
  private ispecRealPtr = 0;
  private ispecImagPtr = 0;
  private ispecCap = 0;
  private outPtr = 0;
  private outCap = 0;

  constructor() {
    const bytes = base64ToBytes(stemsdspWasmBase64);
    const module = new WebAssembly.Module(bytes);
    // malloc/abort paths reference WASI fd_* even though nothing ever calls them
    // at runtime (same stubs as WasmPeaks/WasmQmAnalysis).
    const noop = () => 0;
    const instance = new WebAssembly.Instance(module, {
      wasi_snapshot_preview1: {
        fd_write: noop,
        fd_close: noop,
        fd_seek: noop,
        fd_read: noop,
        proc_exit: () => {},
        environ_get: noop,
        environ_sizes_get: noop,
      },
    });
    this.ex = instance.exports as unknown as StemsDspExports;
    this.ex._initialize?.();
  }

  private heapF32(): Float32Array {
    return new Float32Array(this.ex.memory.buffer);
  }

  private ensure(ptrField: 'sigPtr' | 'outPtr', capField: 'sigCap' | 'outCap', floats: number): void {
    if (floats <= this[capField]) return;
    if (this[ptrField]) this.ex.free(this[ptrField]);
    this[ptrField] = this.ex.malloc(floats * 4);
    if (!this[ptrField]) throw new Error(`stemsdsp: out of WASM memory (${floats * 4} bytes)`);
    this[capField] = floats;
  }

  private ensurePair(
    which: 'stft' | 'ispec',
    floats: number,
  ): { real: number; imag: number } {
    const capField = which === 'stft' ? 'stftCap' : 'ispecCap';
    if (floats > this[capField]) {
      const rField = which === 'stft' ? 'stftRealPtr' : 'ispecRealPtr';
      const iField = which === 'stft' ? 'stftImagPtr' : 'ispecImagPtr';
      if (this[rField]) {
        this.ex.free(this[rField]);
        this.ex.free(this[iField]);
      }
      this[rField] = this.ex.malloc(floats * 4);
      this[iField] = this.ex.malloc(floats * 4);
      if (!this[rField] || !this[iField]) throw new Error('stemsdsp: out of WASM memory');
      this[capField] = floats;
    }
    return which === 'stft'
      ? { real: this.stftRealPtr, imag: this.stftImagPtr }
      : { real: this.ispecRealPtr, imag: this.ispecImagPtr };
  }

  /**
   * Forward STFT (Hann, 1/sqrt(n)). Returns heap views over the frame-major
   * spectra - read them before the next call.
   */
  stft(signal: Float32Array, fftSize: number, hop: number): StftViews {
    const numFrames = Math.floor((signal.length - fftSize) / hop) + 1;
    const numBins = fftSize / 2 + 1;
    this.ensure('sigPtr', 'sigCap', signal.length);
    const spec = this.ensurePair('stft', numFrames * numBins);
    const heap = this.heapF32();
    heap.set(signal, this.sigPtr / 4);
    const rc = this.ex.stems_stft(this.sigPtr, signal.length, fftSize, hop, spec.real, spec.imag);
    if (rc < 0) throw new Error('stemsdsp: stems_stft failed');
    return {
      real: heap.subarray(spec.real / 4, spec.real / 4 + numFrames * numBins),
      imag: heap.subarray(spec.imag / 4, spec.imag / 4 + numFrames * numBins),
      numFrames,
      numBins,
    };
  }

  /**
   * Writable heap views for the iSTFT input spectra (frame-major). The caller
   * fills these (e.g. transposing the model's frequency output) then calls
   * istft() with the same geometry.
   */
  ispecViews(numFrames: number, numBins: number): { real: Float32Array; imag: Float32Array } {
    const spec = this.ensurePair('ispec', numFrames * numBins);
    const heap = this.heapF32();
    return {
      real: heap.subarray(spec.real / 4, spec.real / 4 + numFrames * numBins),
      imag: heap.subarray(spec.imag / 4, spec.imag / 4 + numFrames * numBins),
    };
  }

  // Downmix/decimate scratch (separate from the STFT buffers).
  private dmLeftPtr = 0;
  private dmRightPtr = 0;
  private dmCap = 0;
  private dmOutPtr = 0;
  private dmOutCap = 0;

  /**
   * Stereo → mono 16kHz (Whisper input) via the C polyphase windowed-sinc
   * decimator. Returns a FRESH Float32Array (not a heap view). Throws when the
   * rate has no small rational relation to 16k (caller falls back to JS).
   */
  downmixTo16k(left: Float32Array, right: Float32Array, sampleRate: number): Float32Array {
    if (!Number.isInteger(sampleRate)) throw new Error('stemsdsp: non-integer rate');
    const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
    const g = gcd(sampleRate, 16000);
    const rateNum = sampleRate / g;
    const rateDen = 16000 / g;
    const n = left.length;
    const outLen = Math.floor(n / (sampleRate / 16000)) + 1;
    if (n > this.dmCap) {
      if (this.dmLeftPtr) {
        this.ex.free(this.dmLeftPtr);
        this.ex.free(this.dmRightPtr);
      }
      this.dmLeftPtr = this.ex.malloc(n * 4);
      this.dmRightPtr = this.ex.malloc(n * 4);
      if (!this.dmLeftPtr || !this.dmRightPtr) throw new Error('stemsdsp: out of WASM memory');
      this.dmCap = n;
    }
    if (outLen > this.dmOutCap) {
      if (this.dmOutPtr) this.ex.free(this.dmOutPtr);
      this.dmOutPtr = this.ex.malloc(outLen * 4);
      if (!this.dmOutPtr) throw new Error('stemsdsp: out of WASM memory');
      this.dmOutCap = outLen;
    }
    const heap = this.heapF32();
    heap.set(left, this.dmLeftPtr / 4);
    heap.set(right, this.dmRightPtr / 4);
    const produced = this.ex.stems_downmix16k(
      this.dmLeftPtr,
      this.dmRightPtr,
      n,
      rateNum,
      rateDen,
      this.dmOutPtr,
      outLen,
    );
    if (produced < 0) throw new Error('stemsdsp: unsupported rate for polyphase decimation');
    return new Float32Array(
      this.heapF32().subarray(this.dmOutPtr / 4, this.dmOutPtr / 4 + produced),
    );
  }

  /**
   * Inverse STFT over the spectra written via ispecViews(). numBins must be
   * fftSize/2+1. Returns a heap view of the output - read before the next call.
   */
  istft(numFrames: number, numBins: number, fftSize: number, hop: number, outLen: number): Float32Array {
    if (this.ispecCap < numFrames * numBins) throw new Error('stemsdsp: call ispecViews() first');
    this.ensure('outPtr', 'outCap', outLen);
    const rc = this.ex.stems_istft(
      this.ispecRealPtr,
      this.ispecImagPtr,
      numFrames,
      numBins,
      fftSize,
      hop,
      outLen,
      this.outPtr,
    );
    if (rc < 0) throw new Error('stemsdsp: stems_istft failed (numBins must be fftSize/2+1)');
    return this.heapF32().subarray(this.outPtr / 4, this.outPtr / 4 + outLen);
  }
}
