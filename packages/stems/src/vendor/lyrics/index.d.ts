/* Types for the vendored loukai lyric-transcription JS (vendor/lyrics/*.js). */
/** Whisper word chunk: transformers.js gives timestamp [start, end]; some stages use start/end. */
export interface Word {
  text: string;
  timestamp?: [number, number | null];
  start?: number;
  end?: number;
}
export interface Line {
  text: string;
  start: number;
  end: number;
}
