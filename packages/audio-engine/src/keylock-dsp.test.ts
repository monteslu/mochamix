import { describe, it, expect } from 'vitest';
import { RubberBandScaler } from './rubberband-scaler.js';

// REAL DSP test: load the actual RubberBand wasm and prove keylock holds PITCH while
// changing TEMPO. Until now nothing exercised the wasm (all .process() tests ran at
// speed 1.0), so a broken time-stretcher would pass silently. We feed a pure sine and
// check the output's fundamental frequency is unchanged at speed 0.5 (half tempo).

const SR = 48000;

/** Estimate fundamental frequency via zero-crossing count over a buffer. */
function estimateHz(buf: Float32Array): number {
  let crossings = 0;
  for (let i = 1; i < buf.length; i++) {
    if (buf[i - 1]! <= 0 && buf[i]! > 0) crossings++;
  }
  return (crossings * SR) / buf.length;
}

/** A source-pull that emits a pure `hz` sine, advancing a shared phase. */
function sinePull(hz: number) {
  let phase = 0;
  const inc = (2 * Math.PI * hz) / SR;
  return (chans: Float32Array[], n: number): number => {
    for (let i = 0; i < n; i++) {
      const s = Math.sin(phase);
      chans[0]![i] = s;
      if (chans[1]) chans[1]![i] = s;
      phase += inc;
    }
    return n;
  };
}

describe('keylock DSP (real RubberBand wasm)', () => {
  it('loads the wasm and reports ready', async () => {
    const sc = new RubberBandScaler();
    // wait for async init
    for (let i = 0; i < 100; i++) {
      const out = [new Float32Array(128), new Float32Array(128)];
      const flowing = sc.process(out, 128, sinePull(440));
      if (flowing && out[0]!.some((x) => x !== 0)) return; // ready + producing
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('RubberBand wasm never became ready / produced output');
  });

  it('holds pitch (~440 Hz) when tempo is halved (the whole point of keylock)', async () => {
    const sc = new RubberBandScaler();
    sc.setRatios(0.5, 1.0); // half tempo, no pitch shift
    const pull = sinePull(440);
    // pump several blocks so the stretcher is past priming/latency, collect steady output
    const collected: number[] = [];
    for (let b = 0; b < 200; b++) {
      const out = [new Float32Array(256), new Float32Array(256)];
      const flowing = sc.process(out, 256, pull);
      if (b > 50 && flowing) for (const v of out[0]!) collected.push(v);
      if (collected.length >= SR) break;
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(collected.length).toBeGreaterThan(4096);
    const hz = estimateHz(new Float32Array(collected));
    // pitch must stay ~440, NOT drop to ~220 (which is what varispeed/no-keylock would do)
    expect(hz).toBeGreaterThan(400);
    expect(hz).toBeLessThan(480);
  });
});
