import { describe, it, expect } from 'vitest';
import { DeckPlayback } from './deck-playback.js';

// Beat sync and Ableton Link need the position to advance at EXACTLY the commanded
// speed (in track frames per engine frame x trackSr / engineSr), on every path.
function track(seconds: number, sr: number) {
  const frames = Math.floor(seconds * sr);
  const ch = new Float32Array(frames);
  for (let i = 0; i < frames; i++) ch[i] = Math.sin(i / 7) * 0.5;
  return { channelData: [ch, ch], channels: 2, frames, sampleRate: sr };
}

describe('playback advances at exactly the commanded rate', () => {
  for (const sr of [48000, 44100]) {
    for (const keylock of [false, true]) {
      for (const speed of [1, 0.97, 1.03]) {
        it(`track ${sr} Hz, keylock ${keylock}, speed ${speed}`, () => {
          const pb = new DeckPlayback(48000);
          pb.loadTrack(track(30, sr));
          pb.setKeylock(keylock);
          const out = [new Float32Array(128), new Float32Array(128)];
          const p0 = pb.getPositionFrames();
          const blocks = 2000;
          for (let b = 0; b < blocks; b++) pb.process(out, 128, speed, true);
          const advanced = pb.getPositionFrames() - p0;
          const want = blocks * 128 * speed * (sr / 48000);
          expect(advanced / want).toBeCloseTo(1, 4);
        });
      }
    }
  }
});
