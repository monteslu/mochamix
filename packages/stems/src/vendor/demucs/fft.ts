/**
 * Radix-2 FFT + STFT/iSTFT for the vendored demucs runner.
 *
 * Based on demucs-web by timcsy (https://github.com/timcsy/demucs-web), MIT.
 * Vendored so we own the runner (see separate.ts). Optimized over upstream:
 * cached bit-reverse tables (upstream recomputed the reversal per element per
 * frame), cached windows/twiddles, caller-provided output buffers so the
 * per-segment hot path allocates nothing, and a cached inverse window-sum so
 * the 8 iSTFTs per segment (4 tracks x 2 channels) don't each recompute and
 * re-divide the identical overlap normalization.
 */

interface Twiddles {
  real: Float32Array;
  imag: Float32Array;
}

const fftTwiddles = new Map<number, Twiddles>();
const ifftTwiddles = new Map<number, Twiddles>();
const hannWindows = new Map<number, Float32Array>();
const bitRevTables = new Map<number, Uint32Array>();

function getTwiddles(cache: Map<number, Twiddles>, n: number, sign: number): Twiddles {
  const hit = cache.get(n);
  if (hit) return hit;
  const real = new Float32Array(n / 2);
  const imag = new Float32Array(n / 2);
  for (let k = 0; k < n / 2; k++) {
    const angle = (sign * 2 * Math.PI * k) / n;
    real[k] = Math.cos(angle);
    imag[k] = Math.sin(angle);
  }
  const t = { real, imag };
  cache.set(n, t);
  return t;
}

export function getHannWindow(size: number): Float32Array {
  const hit = hannWindows.get(size);
  if (hit) return hit;
  const window = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size));
  }
  hannWindows.set(size, window);
  return window;
}

function getBitRevTable(n: number): Uint32Array {
  const hit = bitRevTables.get(n);
  if (hit) return hit;
  const bits = Math.log2(n) | 0;
  const table = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    let v = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (v & 1);
      v >>= 1;
    }
    table[i] = r;
  }
  bitRevTables.set(n, table);
  return table;
}

/** In-place butterflies over (realOut, imagOut), which must hold bit-reversed input. */
function butterflies(realOut: Float32Array, imagOut: Float32Array, n: number, tw: Twiddles): void {
  for (let size = 2; size <= n; size *= 2) {
    const halfSize = size / 2;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0; j < halfSize; j++) {
        const k = j * step;
        const tReal = tw.real[k]!;
        const tImag = tw.imag[k]!;
        const idx1 = i + j;
        const idx2 = i + j + halfSize;
        const eReal = realOut[idx1]!;
        const eImag = imagOut[idx1]!;
        const oReal = realOut[idx2]! * tReal - imagOut[idx2]! * tImag;
        const oImag = realOut[idx2]! * tImag + imagOut[idx2]! * tReal;
        realOut[idx1] = eReal + oReal;
        imagOut[idx1] = eImag + oImag;
        realOut[idx2] = eReal - oReal;
        imagOut[idx2] = eImag - oImag;
      }
    }
  }
}

/** Forward FFT of a real signal. Writes into caller-provided realOut/imagOut. */
export function fft(realOut: Float32Array, imagOut: Float32Array, realIn: Float32Array, n: number): void {
  const rev = getBitRevTable(n);
  for (let i = 0; i < n; i++) {
    realOut[i] = realIn[rev[i]!]!;
    imagOut[i] = 0;
  }
  butterflies(realOut, imagOut, n, getTwiddles(fftTwiddles, n, -1));
}

/** Inverse FFT of a complex spectrum. Writes into caller-provided realOut/imagOut. */
export function ifft(
  realOut: Float32Array,
  imagOut: Float32Array,
  realIn: Float32Array,
  imagIn: Float32Array,
  n: number,
): void {
  const rev = getBitRevTable(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i]!;
    realOut[i] = realIn[j]!;
    imagOut[i] = imagIn[j]!;
  }
  butterflies(realOut, imagOut, n, getTwiddles(ifftTwiddles, n, 1));
  for (let i = 0; i < n; i++) {
    realOut[i] = realOut[i]! / n;
    imagOut[i] = imagOut[i]! / n;
  }
}

export interface Stft {
  real: Float32Array;
  imag: Float32Array;
  numFrames: number;
  numBins: number;
}

/**
 * STFT with Hann window and 1/sqrt(n) scaling (demucs convention).
 * Pass `out` (from a previous call with identical geometry) to reuse buffers.
 */
export function stft(signal: Float32Array, fftSize: number, hopSize: number, out?: Stft): Stft {
  const numFrames = Math.floor((signal.length - fftSize) / hopSize) + 1;
  const numBins = fftSize / 2 + 1;
  const window = getHannWindow(fftSize);
  const scale = 1.0 / Math.sqrt(fftSize);

  const result: Stft =
    out && out.numFrames === numFrames && out.numBins === numBins
      ? out
      : {
          real: new Float32Array(numFrames * numBins),
          imag: new Float32Array(numFrames * numBins),
          numFrames,
          numBins,
        };
  const frameReal = scratchA(fftSize);
  const frameImag = scratchB(fftSize);
  const windowedFrame = scratchC(fftSize);

  for (let frame = 0; frame < numFrames; frame++) {
    const start = frame * hopSize;
    for (let i = 0; i < fftSize; i++) {
      windowedFrame[i] = signal[start + i]! * window[i]!;
    }
    fft(frameReal, frameImag, windowedFrame, fftSize);
    const outOffset = frame * numBins;
    for (let k = 0; k < numBins; k++) {
      result.real[outOffset + k] = frameReal[k]! * scale;
      result.imag[outOffset + k] = frameImag[k]! * scale;
    }
  }
  return result;
}

// Shared per-module FFT scratch (single-threaded worker; hot path allocates nothing).
let sA: Float32Array | null = null;
let sB: Float32Array | null = null;
let sC: Float32Array | null = null;
let sD: Float32Array | null = null;
const scratchA = (n: number) => (sA && sA.length === n ? sA : (sA = new Float32Array(n)));
const scratchB = (n: number) => (sB && sB.length === n ? sB : (sB = new Float32Array(n)));
const scratchC = (n: number) => (sC && sC.length === n ? sC : (sC = new Float32Array(n)));
const scratchD = (n: number) => (sD && sD.length === n ? sD : (sD = new Float32Array(n)));

// The overlap-add normalization (sum of squared window per sample) depends only on
// the iSTFT geometry, which is constant across all 8 calls per segment and across
// segments. Cache its reciprocal (0 where the guard would have skipped division).
const windowSumRecips = new Map<string, Float32Array>();

function getWindowSumRecip(
  numFrames: number,
  fftSize: number,
  hopSize: number,
  outputLength: number,
): Float32Array {
  const key = `${numFrames}/${fftSize}/${hopSize}/${outputLength}`;
  const hit = windowSumRecips.get(key);
  if (hit) return hit;
  const window = getHannWindow(fftSize);
  const windowSum = new Float32Array(outputLength);
  for (let frame = 0; frame < numFrames; frame++) {
    const start = frame * hopSize;
    for (let i = 0; i < fftSize && start + i < outputLength; i++) {
      windowSum[start + i] = windowSum[start + i]! + window[i]! * window[i]!;
    }
  }
  const recip = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    recip[i] = windowSum[i]! > 1e-8 ? 1 / windowSum[i]! : 0;
  }
  windowSumRecips.set(key, recip);
  return recip;
}

/**
 * iSTFT with Hann window and sqrt(n) scaling, spec laid out frame-major
 * (frame * numBins + bin), overlap-add normalized by the summed squared window.
 * Pass `out` of the right length to skip the output allocation.
 */
export function istft(
  specReal: Float32Array,
  specImag: Float32Array,
  numFrames: number,
  numBins: number,
  fftSize: number,
  hopSize: number,
  length?: number,
  out?: Float32Array,
): Float32Array {
  const outputLength = length || (numFrames - 1) * hopSize + fftSize;
  const output = out && out.length === outputLength ? out : new Float32Array(outputLength);
  output.fill(0);
  const window = getHannWindow(fftSize);
  const scale = Math.sqrt(fftSize);

  const fullReal = scratchA(fftSize);
  const fullImag = scratchB(fftSize);
  const outReal = scratchC(fftSize);
  const outImag = scratchD(fftSize);

  for (let frame = 0; frame < numFrames; frame++) {
    fullReal.fill(0);
    fullImag.fill(0);
    const rowOffset = frame * numBins;
    for (let k = 0; k < numBins; k++) {
      fullReal[k] = specReal[rowOffset + k]!;
      fullImag[k] = specImag[rowOffset + k]!;
    }
    // Hermitian symmetry: rebuild the negative-frequency half.
    for (let k = 1; k < numBins - 1; k++) {
      fullReal[fftSize - k] = fullReal[k]!;
      fullImag[fftSize - k] = -fullImag[k]!;
    }
    ifft(outReal, outImag, fullReal, fullImag, fftSize);

    const start = frame * hopSize;
    for (let i = 0; i < fftSize && start + i < outputLength; i++) {
      output[start + i] = output[start + i]! + outReal[i]! * window[i]! * scale;
    }
  }

  const recip = getWindowSumRecip(numFrames, fftSize, hopSize, outputLength);
  for (let i = 0; i < outputLength; i++) {
    output[i] = output[i]! * recip[i]!;
  }
  return output;
}

/**
 * Reflect-pad a signal (demucs-web edge semantics preserved exactly).
 * Pass `out` of length padLeft + signal.length + padRight to skip the allocation.
 */
export function reflectPad(
  signal: Float32Array,
  padLeft: number,
  padRight: number,
  out?: Float32Array,
): Float32Array {
  const length = signal.length;
  const total = padLeft + length + padRight;
  const output = out && out.length === total ? out : new Float32Array(total);

  for (let i = 0; i < padLeft; i++) {
    const srcIdx = Math.min(padLeft - i, length - 1);
    output[i] = signal[srcIdx]!;
  }
  output.set(signal, padLeft);
  for (let i = 0; i < padRight; i++) {
    const srcIdx = Math.max(0, length - 2 - i);
    output[padLeft + length + i] = signal[srcIdx]!;
  }
  return output;
}
