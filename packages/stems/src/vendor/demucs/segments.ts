/**
 * Segment planning for the demucs runner (shared by the CPU and GPU paths).
 * Based on demucs-web by timcsy (https://github.com/timcsy/demucs-web), MIT.
 */
import { CONSTANTS } from './constants.js';

const { TRAINING_SAMPLES, SEGMENT_OVERLAP } = CONSTANTS;

/**
 * Segment start offsets: stride apart, with the FINAL segment aligned so it
 * ends exactly at totalSamples (upstream's grid-aligned tail was up to ~97%
 * zero padding - a whole wasted GPU+CPU run on most tracks). Always ≥1 segment.
 */
export function segmentStarts(
  totalSamples: number,
  segment = TRAINING_SAMPLES,
  overlap = SEGMENT_OVERLAP,
): number[] {
  const stride = Math.floor(segment * (1 - overlap));
  const starts: number[] = [];
  for (let s = 0; ; s += stride) {
    if (s + segment >= totalSamples) {
      starts.push(Math.max(0, totalSamples - segment));
      break;
    }
    starts.push(s);
  }
  return starts;
}
