import type { Line } from './index.js';
export function snapToVocalEnergy(lines: Line[], rms: Float32Array, opts: { hopSec: number; searchSec: number; silentFrac: number }): Line[];
export function planVocalSegments(rms: Float32Array, opts: unknown): unknown;
