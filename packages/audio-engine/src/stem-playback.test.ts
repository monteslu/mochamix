import { describe, it, expect } from 'vitest';
import { DeckPlayback } from './deck-playback.js';

// Stem-deck mixing: a deck loaded with 4 stems plays SUM(stem_i × gain_i) at the
// same position. This is the live-mashup engine — muting a stem (gain 0) removes it.

const ENGINE_SR = 48000;

/** A stem that is a constant DC level (easy to reason about when summed). */
function dcStem(level: number, seconds = 1, sr = ENGINE_SR) {
  const frames = Math.floor(seconds * sr);
  const ch = new Float32Array(frames).fill(level);
  return { channelData: [ch, ch], channels: 2, frames, sampleRate: sr };
}

function firstSample(pb: DeckPlayback): number {
  const out = [new Float32Array(128), new Float32Array(128)];
  pb.process(out, 128, 1, true);
  return out[0]![0]!;
}

describe('stem deck mixing', () => {
  it('sums all 4 stems at full gain', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    // levels chosen small so the sum stays in range
    pb.loadStems([dcStem(0.1), dcStem(0.2), dcStem(0.05), dcStem(0.15)]);
    expect(pb.hasStems()).toBe(true);
    // sum = 0.1 + 0.2 + 0.05 + 0.15 = 0.5
    expect(firstSample(pb)).toBeCloseTo(0.5, 3);
  });

  it('muting a stem (gain 0) removes its contribution', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.1), dcStem(0.2), dcStem(0.05), dcStem(0.15)]);
    pb.setStemGain(3, 0); // mute "vocals" (0.15)
    expect(firstSample(pb)).toBeCloseTo(0.35, 3); // 0.5 - 0.15
  });

  it('soloing a stem (others 0) isolates it — the mashup move', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.1), dcStem(0.2), dcStem(0.05), dcStem(0.15)]);
    pb.setStemGain(0, 0);
    pb.setStemGain(1, 0);
    pb.setStemGain(2, 0);
    // only vocals (0.15) left
    expect(firstSample(pb)).toBeCloseTo(0.15, 3);
  });

  it('partial gain scales a stem', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.4), dcStem(0), dcStem(0), dcStem(0)]);
    pb.setStemGain(0, 0.5);
    expect(firstSample(pb)).toBeCloseTo(0.2, 3); // 0.4 × 0.5
  });

  it('all stems advance the shared position together', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.1), dcStem(0.1), dcStem(0.1), dcStem(0.1)]);
    const start = pb.getPositionFraction();
    const out = [new Float32Array(128), new Float32Array(128)];
    for (let b = 0; b < 5; b++) pb.process(out, 128, 1, true);
    expect(pb.getPositionFraction()).toBeGreaterThan(start);
  });

  it('loading a normal track over a stem deck fully takes over (clears stems)', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.1), dcStem(0.2), dcStem(0.05), dcStem(0.15)]);
    expect(pb.hasStems()).toBe(true);
    // Replace with a single non-stem track.
    pb.loadTrack(dcStem(0.3));
    expect(pb.hasStems()).toBe(false); // stem state dropped
    // Plays the single source (0.3), not the old stem sum (0.5).
    expect(firstSample(pb)).toBeCloseTo(0.3, 3);
  });
});

/** A stem whose sample VALUE encodes its source position (v = i / frames), so a
 * test can decode WHERE the audio is actually reading from - catching desyncs
 * between the published position and the audible output. */
function rampStem(seconds = 10, sr = ENGINE_SR) {
  const frames = Math.floor(seconds * sr);
  const ch = new Float32Array(frames);
  for (let i = 0; i < frames; i++) ch[i] = i / frames;
  return { channelData: [ch, ch], channels: 2, frames, sampleRate: sr };
}

describe('stem deck seek follows in the AUDIO (regression: cue/seek moved the UI but playback stayed put)', () => {
  function makeSoloRampDeck() {
    const pb = new DeckPlayback(ENGINE_SR);
    const s = rampStem();
    pb.loadStems([s, s, s, s]);
    // solo stem 0 so the summed output value decodes directly to a source index
    pb.setStemGain(1, 0);
    pb.setStemGain(2, 0);
    pb.setStemGain(3, 0);
    return { pb, frames: s.frames };
  }

  it('keylocked stem deck: the audio jumps to the seek target', async () => {
    const { pb, frames } = makeSoloRampDeck();
    pb.setKeylock(true);
    const out = [new Float32Array(128), new Float32Array(128)];
    // speed 1.2 keeps the scaler path engaged. RubberBand's wasm glue resolves
    // async - yield the event loop between blocks (same idiom as keylock-dsp.test)
    // and wait until the scaler is actually flowing.
    let before = 0;
    for (let i = 0; i < 200; i++) {
      pb.process(out, 128, 1.2, true);
      before = out[0]![64]! * frames;
      if (before > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(before).toBeGreaterThan(0); // scaler flowing pre-seek
    const mid = Math.floor(frames / 2);
    pb.seekFrames(mid);
    // Re-prime after the reset, yielding so the scaler keeps flowing.
    let decoded = 0;
    for (let i = 0; i < 100; i++) {
      pb.process(out, 128, 1.2, true);
      decoded = out[0]![64]! * frames;
      if (decoded > mid - 48000) break;
      await new Promise((r) => setTimeout(r, 2));
    }
    // The audible read position must be near the seek target, not the old spot.
    expect(decoded).toBeGreaterThan(mid - 48000);
    expect(decoded).toBeLessThan(mid + 96000);
    expect(decoded).toBeGreaterThan(before + frames / 4);
  });

  it('linear stem deck (no keylock): the audio jumps to the seek target', () => {
    const { pb, frames } = makeSoloRampDeck();
    const out = [new Float32Array(128), new Float32Array(128)];
    for (let i = 0; i < 10; i++) pb.process(out, 128, 1.0, true);
    const mid = Math.floor(frames / 2);
    pb.seekFrames(mid);
    pb.process(out, 128, 1.0, true);
    const decoded = out[0]![64]! * frames;
    expect(Math.abs(decoded - mid)).toBeLessThan(2048);
  });

  it('slip snap realigns keylocked stem audio to the ghost position', async () => {
    const { pb, frames } = makeSoloRampDeck();
    pb.setKeylock(true);
    const out = [new Float32Array(128), new Float32Array(128)];
    for (let i = 0; i < 200; i++) {
      pb.process(out, 128, 1.2, true);
      if (out[0]![64]! > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    pb.setSlip(true);
    // "scratch" backwards while slipping: the ghost keeps moving forward
    for (let i = 0; i < 40; i++) pb.process(out, 128, -0.5, true);
    pb.setSlip(false); // snap to ghost
    let decoded = 0;
    let published = 0;
    for (let i = 0; i < 100; i++) {
      pb.process(out, 128, 1.2, true);
      decoded = out[0]![64]! * frames;
      published = pb.getPositionFraction() * frames;
      if (decoded > 0 && Math.abs(decoded - published) < 48000) break;
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(decoded).toBeGreaterThan(0);
    expect(Math.abs(decoded - published)).toBeLessThan(96000);
  });
});

describe('Stem FX send', () => {
  it('the send stem leaves the mix and appears only on the send output', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.1), dcStem(0.2), dcStem(0.05), dcStem(0.15)]);
    pb.setSendStem(3);
    const out = [new Float32Array(128), new Float32Array(128)];
    const send = [new Float32Array(128), new Float32Array(128)];
    pb.process(out, 128, 1, true, send);
    expect(out[0]![0]).toBeCloseTo(0.35, 3); // mix without vocals
    expect(send[0]![0]).toBeCloseTo(0.15, 3); // vocals alone
    expect(send[1]![0]).toBeCloseTo(0.15, 3);
  });
  it('no send stem: everything stays in the mix, the send is silent', () => {
    const pb = new DeckPlayback(ENGINE_SR);
    pb.loadStems([dcStem(0.1), dcStem(0.2), dcStem(0.05), dcStem(0.15)]);
    pb.setSendStem(-1);
    const out = [new Float32Array(128), new Float32Array(128)];
    const send = [new Float32Array(128).fill(9), new Float32Array(128).fill(9)];
    pb.process(out, 128, 1, true, send);
    expect(out[0]![0]).toBeCloseTo(0.5, 3);
    expect(send[0]![0]).toBe(0);
  });
});
it('uses only published separation and keeps playback position',()=>{
 const pb=new DeckPlayback(ENGINE_SR)
 pb.loadTrack(dcStem(.5))
 const b=new SharedArrayBuffer(12+32*ENGINE_SR)
 new Float32Array(b,12).fill(.125)
 pb.progressive(b,ENGINE_SR)
 pb.setStemGain(3,0)
 expect(firstSample(pb)).toBeCloseTo(.5)
 Atomics.store(new Int32Array(b,0,1),0,1024)
 expect(firstSample(pb)).toBeCloseTo(.375)
 for(let i=0;i<7;i++)firstSample(pb)
 expect(firstSample(pb)).toBeCloseTo(.5)
 pb.loadTrack(dcStem(.2))
 expect(pb.hasStems()).toBe(false)
})
