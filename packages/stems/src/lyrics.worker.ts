/**
 * Lyrics transcription worker: Whisper over a vocal stem, off the renderer thread (the UI
 * and any playing deck stay smooth). WebGPU works in workers.
 */

import rawr from 'rawr';
import { worker as workerTransport } from 'rawr/transports/worker';
import { transcribeLyrics, type TranscribeOpts } from './transcribe.js';

const peer = rawr({
  transport: workerTransport(),
  methods: {
    async transcribe(leftBuf: ArrayBuffer, rightBuf: ArrayBuffer, sampleRate: number, opts: Omit<TranscribeOpts, 'onLog'>) {
      return transcribeLyrics({ left: new Float32Array(leftBuf), right: new Float32Array(rightBuf) }, sampleRate, {
        ...opts,
        onLog: (m) => (peer as unknown as { notifiers: { log: (m: string) => void } }).notifiers.log(m),
      });
    },
  },
});
