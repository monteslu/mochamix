/**
 * htdemucs model constants. Based on demucs-web by timcsy
 * (https://github.com/timcsy/demucs-web), MIT.
 */
export const CONSTANTS = {
  /** The model is trained at 44.1 kHz - feed it 44.1k audio (see separate.ts). */
  SAMPLE_RATE: 44100,
  FFT_SIZE: 4096,
  HOP_SIZE: 1024,
  /** Samples per model segment (~7.8 s @ 44.1k) - the fixed input width. */
  TRAINING_SAMPLES: 343980,
  MODEL_SPEC_BINS: 2048,
  MODEL_SPEC_FRAMES: 336,
  SEGMENT_OVERLAP: 0.25,
  TRACKS: ['drums', 'bass', 'other', 'vocals'],
} as const;
