/**
 * Flexible (variable-tempo) beatgrid from the analyzer's real downbeats (bar starts).
 * Live drummers and pre-click-track recordings drift; a constant BPM grid then walks off
 * the music. When the bar lengths vary, the beats are the bar starts split into 4 equal
 * beats each (bar-resolution tempo map, like Traktor/Mixxx beat maps at the bar level).
 * Pure functions; the engine uses them for quantize, loops and beat jumps.
 */

/** Coefficient of variation of the bar lengths above which a track is "variable". */
export const VARIABLE_TEMPO_CV = 0.02;

/** True when the bar lengths vary enough that a constant grid would drift. */
export function isVariableTempo(downbeats: ArrayLike<number>, cv = VARIABLE_TEMPO_CV): boolean {
  if (downbeats.length < 8) return false;
  const lens: number[] = [];
  for (let i = 1; i < downbeats.length; i++) lens.push(downbeats[i]! - downbeats[i - 1]!);
  // ignore outliers from a missed/extra downbeat: use the middle 80%
  lens.sort((a, b) => a - b);
  const mid = lens.slice(Math.floor(lens.length * 0.1), Math.ceil(lens.length * 0.9));
  const mean = mid.reduce((a, b) => a + b, 0) / mid.length;
  if (!(mean > 0)) return false;
  const sd = Math.sqrt(mid.reduce((a, b) => a + (b - mean) ** 2, 0) / mid.length);
  return sd / mean > cv;
}

/** Beat frames: each bar split into `beatsPerBar` equal beats. */
export function beatsFromDownbeats(downbeats: ArrayLike<number>, beatsPerBar = 4): Float64Array {
  const n = downbeats.length;
  if (n < 2) return new Float64Array(0);
  const out = new Float64Array((n - 1) * beatsPerBar + 1);
  for (let i = 0; i < n - 1; i++) {
    const a = downbeats[i]!;
    const step = (downbeats[i + 1]! - a) / beatsPerBar;
    for (let b = 0; b < beatsPerBar; b++) out[i * beatsPerBar + b] = a + b * step;
  }
  out[out.length - 1] = downbeats[n - 1]!;
  return out;
}

/** Index of the last beat at or before `frame` (binary search; -1 before the first). */
export function beatIndexAt(beats: Float64Array, frame: number): number {
  let lo = 0;
  let hi = beats.length - 1;
  if (hi < 0 || frame < beats[0]!) return -1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (beats[m]! <= frame) lo = m;
    else hi = m - 1;
  }
  return lo;
}

export function nearestBeat(beats: Float64Array, frame: number): number {
  const i = beatIndexAt(beats, frame);
  if (i < 0) return beats[0] ?? frame;
  const a = beats[i]!;
  const b = beats[i + 1];
  return b !== undefined && b - frame < frame - a ? b : a;
}

/** Local beat length (frames) at `frame`; edges use the nearest bar's spacing. */
export function beatLengthAt(beats: Float64Array, frame: number): number {
  if (beats.length < 2) return 0;
  const i = Math.max(0, Math.min(beats.length - 2, beatIndexAt(beats, frame)));
  return beats[i + 1]! - beats[i]!;
}

/** The frame `n` beats away from `frame` along the map (fractional beats allowed). */
export function advanceBeats(beats: Float64Array, frame: number, n: number): number {
  if (beats.length < 2) return frame;
  let i = Math.max(0, Math.min(beats.length - 2, beatIndexAt(beats, frame)));
  let pos = (frame - beats[i]!) / (beats[i + 1]! - beats[i]!) + n; // in beats from beats[i]
  while (pos >= 1 && i < beats.length - 2) {
    pos -= 1;
    i++;
  }
  while (pos < 0 && i > 0) {
    pos += 1;
    i--;
  }
  return beats[i]! + pos * (beats[i + 1]! - beats[i]!);
}
