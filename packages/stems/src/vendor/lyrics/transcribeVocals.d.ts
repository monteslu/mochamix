import type { Word } from './index.js';
export function transcribeVocals(
  input: { vocals: { left: Float32Array; right: Float32Array }; sampleRate: number; duration: number; asr: unknown; tf: unknown },
  opts?: { timestampMode?: string; language?: string; whisperPrompt?: string | null; device?: string },
  emit?: { onLog?: (m: string) => void },
): Promise<{ words: Word[]; text: string; seconds: number; mono: Float32Array; rms: Float32Array; hopSec: number; silentFrac: number }>;
