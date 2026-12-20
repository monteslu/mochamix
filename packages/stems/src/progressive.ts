import type { SeparatedStems } from './separate.js';
const names = ['drums', 'bass', 'other', 'vocals'] as const;
/** Planar stereo for each part. Publish only complete frames after crossfading overlaps. */
export async function progressive(
  left: Float32Array,
  right: Float32Array,
  rate: number,
  buffer: SharedArrayBuffer,
  separate: (l: Float32Array, r: Float32Array) => Promise<SeparatedStems>,
  progress: (v: number) => void,
) {
  const frames = left.length,
    capacity = (buffer.byteLength - 12) / 32;
  if (capacity < frames || !Number.isInteger(capacity)) throw Error('Progressive buffer too short');
  const ready = new Int32Array(buffer, 0, 3),
    stems = {} as SeparatedStems;
  names.forEach((n, i) => {
    stems[n] = {
      left: new Float32Array(buffer, 12 + 8 * i * capacity, frames),
      right: new Float32Array(buffer, 12 + 4 * (2 * i + 1) * capacity, frames),
    };
  });
  const stride = rate * 12,
    overlap = rate;
  // Header words hold the contiguous prefix, preferred start and published tail end.
  const pivot = Math.min(frames - 1, Math.max(0, Atomics.load(ready, 1)));
  Atomics.store(ready, 1, pivot);
  const spans = pivot
    ? ([
        [pivot, frames],
        [0, pivot],
      ] as const)
    : ([[0, frames]] as const);
  for (const [lo, hi] of spans) {
    for (let start = lo; start < hi; start += stride) {
      const end = Math.min(frames, start + stride + overlap);
      const part = await separate(left.subarray(start, end), right.subarray(start, end));
      for (const n of names)
        for (const side of ['left', 'right'] as const) {
          const src = part[n][side],
            dst = stems[n][side];
          const fade = start !== lo ? Math.min(hi - start, overlap, src.length) : 0;
          for (let i = 0; i < fade; i++) {
            const f = i / fade;
            dst[start + i] = dst[start + i]! * (1 - f) + src[i]! * f;
          }
          dst.set(src.subarray(fade, hi - start), start + fade);
        }
      const done = Math.min(hi, end === frames ? end : start + stride);
      Atomics.store(ready, lo ? 2 : 0, done);
      progress((lo ? done - lo : frames - hi + done) / frames);
      if (done === hi) break;
    }
  }
  if (pivot) Atomics.store(ready, 0, frames);
  return stems;
}
