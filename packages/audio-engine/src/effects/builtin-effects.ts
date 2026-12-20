/**
 * Built-in effects — a useful subset of Mixxx's 24, built as NATIVE Web Audio
 * nodes (06-ui-controllers-effects.md §3 mapping table). The DSP runs in the
 * browser's optimized C++ (BiquadFilter/Delay/Convolver/WaveShaper), NOT in JS,
 * so these satisfy the "zero heavy lifting in JS" rule (10 §0) for free.
 *
 * Each factory returns an EffectInstance: an input→[nodes]→output subgraph + a
 * setParam(key, value). The unit handles wet/dry mixing.
 */

import type { EffectInstance, RegisteredEffect, EffectManifest } from './effect-types.js';

// --- Filter (combined LPF + HPF — the QuickEffect default) ------------------

const FILTER_MANIFEST: EffectManifest = {
  id: 'filter',
  name: 'Filter',
  params: [
    {
      key: 'lpf',
      label: 'LPF',
      min: 20,
      max: 22000,
      default: 22000,
      defaultLink: 'linkedLeft',
      scale: 'log',
      neutral: 1,
    },
    {
      key: 'hpf',
      label: 'HPF',
      min: 20,
      max: 22000,
      default: 20,
      defaultLink: 'linkedRight',
      scale: 'log',
      neutral: 0,
    },
    { key: 'q', label: 'Resonance', min: 0.1, max: 10, default: 0.7, defaultLink: 'none' },
  ],
};

function createFilter(ctx: BaseAudioContext): EffectInstance {
  const hpf = new BiquadFilterNode(ctx, { type: 'highpass', frequency: 20, Q: 0.7 });
  const lpf = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 22000, Q: 0.7 });
  hpf.connect(lpf);
  return {
    manifest: FILTER_MANIFEST,
    input: hpf,
    output: lpf,
    setParam(key, value) {
      if (key === 'lpf') lpf.frequency.value = value;
      else if (key === 'hpf') hpf.frequency.value = value;
      else if (key === 'q') {
        lpf.Q.value = value;
        hpf.Q.value = value;
      }
    },
    dispose() {
      hpf.disconnect();
      lpf.disconnect();
    },
  };
}

// --- Echo (tempo-synced feedback delay, Mixxx Echo) --------------------------

/** Musical note values (in beats) a synced time knob snaps to. */
export const BEAT_STEPS = [1 / 16, 1 / 8, 3 / 16, 1 / 4, 3 / 8, 1 / 2, 3 / 4, 1, 1.5, 2, 3, 4, 8];
/** Snap a beat count to the nearest musical value (log distance). */
export function snapBeats(beats: number): number {
  let best = BEAT_STEPS[0]!;
  for (const b of BEAT_STEPS) if (Math.abs(Math.log(b / beats)) < Math.abs(Math.log(best / beats))) best = b;
  return best;
}
/** Seconds for `beats` at `bpm`. */
export function beatsToSeconds(beats: number, bpm: number): number {
  return (snapBeats(beats) * 60) / (bpm > 0 ? bpm : 120);
}

const ECHO_MANIFEST: EffectManifest = {
  id: 'echo',
  name: 'Echo',
  params: [
    { key: 'beats', label: 'Time (beats)', min: 1 / 16, max: 2, default: 0.5, defaultLink: 'none', scale: 'log' },
    { key: 'feedback', label: 'Feedback', min: 0, max: 0.95, default: 0.5, defaultLink: 'linked' },
  ],
};

const TAPE:EffectManifest={...ECHO_MANIFEST,id:'tape',name:'Tape delay'}
function createEcho(ctx: BaseAudioContext,tape=false): EffectInstance {
  const input = new GainNode(ctx, { gain: 1 });
  const delay = new DelayNode(ctx, { delayTime: 0.25, maxDelayTime: 4 });
  const feedback = new GainNode(ctx, { gain: 0.5 });
  const output = new GainNode(ctx, { gain: 1 });
  input.connect(delay);
  delay.connect(output);
  const tone=tape?new BiquadFilterNode(ctx,{type:'lowpass',frequency:3200,Q:.5}):null
  const wow=tape?new OscillatorNode(ctx,{frequency:.63}):null
  if(tone&&wow){
   delay.connect(tone).connect(feedback)
   wow.connect(new GainNode(ctx,{gain:.0012})).connect(delay.delayTime)
   wow.start()
  }else delay.connect(feedback);
  feedback.connect(delay);
  let beats = 0.5;
  let bpm = 120;
  const apply = () => delay.delayTime.setTargetAtTime(beatsToSeconds(beats, bpm), ctx.currentTime, 0.02);
  return {
    manifest: tape?TAPE:ECHO_MANIFEST,
    input,
    output,
    setParam(key, value) {
      if (key === 'beats') {
        beats = value;
        apply();
      } else if (key === 'feedback') feedback.gain.value = value;
    },
    setTempo(t) {
      bpm = t;
      apply();
    },
    dispose() {
      input.disconnect();
      delay.disconnect();
      wow?.stop();wow?.disconnect();tone?.disconnect();feedback.disconnect();
      output.disconnect();
    },
  };
}

// --- LFO helper: a beat-synced oscillator driving an AudioParam ----------------

function makeLfo(ctx: BaseAudioContext, type: OscillatorType = 'sine') {
  const osc = new OscillatorNode(ctx, { type, frequency: 1 });
  const depth = new GainNode(ctx, { gain: 0 });
  osc.connect(depth);
  osc.start();
  let periodBeats = 1;
  let bpm = 120;
  const apply = () =>
    osc.frequency.setTargetAtTime(bpm / 60 / snapBeats(periodBeats), ctx.currentTime, 0.05);
  return {
    out: depth,
    setDepth: (v: number) => depth.gain.setTargetAtTime(v, ctx.currentTime, 0.02),
    setPeriod: (beats: number) => {
      periodBeats = beats;
      apply();
    },
    setTempo: (t: number) => {
      bpm = t;
      apply();
    },
    dispose: () => {
      osc.stop();
      osc.disconnect();
      depth.disconnect();
    },
  };
}

const periodParam = (def = 1) => ({ key: 'period', label: 'Period (beats)', min: 1 / 8, max: 8, default: def, defaultLink: 'none' as const, scale: 'log' as const });

// --- Flanger ---------------------------------------------------------------------

const FLANGER_MANIFEST: EffectManifest = {
  id: 'flanger',
  name: 'Flanger',
  params: [
    { key: 'depth', label: 'Depth', min: 0, max: 1, default: 0.6, defaultLink: 'linked' },
    periodParam(4),
    { key: 'feedback', label: 'Regen', min: 0, max: 0.9, default: 0.5, defaultLink: 'none' },
  ],
};

function createFlanger(ctx: BaseAudioContext): EffectInstance {
  const input = new GainNode(ctx, { gain: 1 });
  const output = new GainNode(ctx, { gain: 0.7 });
  const delay = new DelayNode(ctx, { delayTime: 0.004, maxDelayTime: 0.02 });
  const fb = new GainNode(ctx, { gain: 0.5 });
  const lfo = makeLfo(ctx);
  input.connect(output); // the comb: direct + modulated delay
  input.connect(delay).connect(output);
  delay.connect(fb).connect(delay);
  lfo.out.connect(delay.delayTime);
  return {
    manifest: FLANGER_MANIFEST,
    input,
    output,
    setParam(key, v) {
      if (key === 'depth') lfo.setDepth(0.0035 * v); // ±3.5 ms around 4 ms
      else if (key === 'period') lfo.setPeriod(v);
      else if (key === 'feedback') fb.gain.value = v;
    },
    setTempo: (t) => lfo.setTempo(t),
    dispose() {
      lfo.dispose();
      for (const n of [input, output, delay, fb]) n.disconnect();
    },
  };
}

// --- Phaser (4 all-pass stages, swept) ------------------------------------------

const PHASER_MANIFEST: EffectManifest = {
  id: 'phaser',
  name: 'Phaser',
  params: [
    { key: 'depth', label: 'Depth', min: 0, max: 1, default: 0.7, defaultLink: 'linked' },
    periodParam(2),
    { key: 'center', label: 'Center', min: 200, max: 4000, default: 900, defaultLink: 'none', scale: 'log' },
  ],
};

function createPhaser(ctx: BaseAudioContext): EffectInstance {
  const input = new GainNode(ctx, { gain: 1 });
  const output = new GainNode(ctx, { gain: 0.7 });
  const stages = Array.from({ length: 4 }, () => new BiquadFilterNode(ctx, { type: 'allpass', frequency: 900, Q: 0.7 }));
  const lfo = makeLfo(ctx);
  input.connect(output);
  let node: AudioNode = input;
  for (const st of stages) {
    node.connect(st);
    node = st;
    lfo.out.connect(st.frequency);
  }
  node.connect(output);
  let center = 900;
  let depth = 0.7;
  const apply = () => {
    for (const st of stages) st.frequency.value = center;
    lfo.setDepth(center * 0.8 * depth);
  };
  apply();
  return {
    manifest: PHASER_MANIFEST,
    input,
    output,
    setParam(key, v) {
      if (key === 'depth') depth = v;
      else if (key === 'center') center = v;
      else if (key === 'period') lfo.setPeriod(v);
      apply();
    },
    setTempo: (t) => lfo.setTempo(t),
    dispose() {
      lfo.dispose();
      for (const n of [input, output, ...stages]) n.disconnect();
    },
  };
}

// --- Tremolo / Gate (beat-synced amplitude) --------------------------------------

function amplitudeEffect(id: string, name: string, shape: OscillatorType): { manifest: EffectManifest; create: (ctx: BaseAudioContext) => EffectInstance } {
  const manifest: EffectManifest = {
    id,
    name,
    params: [
      { key: 'depth', label: 'Depth', min: 0, max: 1, default: 0.8, defaultLink: 'linked' },
      periodParam(shape === 'square' ? 0.25 : 0.5),
    ],
  };
  return {
    manifest,
    create(ctx) {
      const input = new GainNode(ctx, { gain: 1 });
      const vca = new GainNode(ctx, { gain: 0.6 });
      const lfo = makeLfo(ctx, shape);
      input.connect(vca);
      lfo.out.connect(vca.gain);
      return {
        manifest,
        input,
        output: vca,
        setParam(key, v) {
          if (key === 'depth') {
            // gain swings between 1-depth and 1
            vca.gain.setTargetAtTime(1 - v / 2, ctx.currentTime, 0.02);
            lfo.setDepth(v / 2);
          } else if (key === 'period') lfo.setPeriod(v);
        },
        setTempo: (t) => lfo.setTempo(t),
        dispose() {
          lfo.dispose();
          input.disconnect();
          vca.disconnect();
        },
      };
    },
  };
}
const TREMOLO = amplitudeEffect('tremolo', 'Tremolo', 'sine');
const GATE = amplitudeEffect('gate', 'Gate', 'square');

// --- Autopan --------------------------------------------------------------------

const AUTOPAN_MANIFEST: EffectManifest = {
  id: 'autopan',
  name: 'Autopan',
  params: [
    { key: 'width', label: 'Width', min: 0, max: 1, default: 0.8, defaultLink: 'linked' },
    periodParam(2),
  ],
};

function createAutopan(ctx: BaseAudioContext): EffectInstance {
  const input = new GainNode(ctx, { gain: 1 });
  const pan = new StereoPannerNode(ctx, { pan: 0 });
  const lfo = makeLfo(ctx);
  input.connect(pan);
  lfo.out.connect(pan.pan);
  return {
    manifest: AUTOPAN_MANIFEST,
    input,
    output: pan,
    setParam(key, v) {
      if (key === 'width') lfo.setDepth(v);
      else if (key === 'period') lfo.setPeriod(v);
    },
    setTempo: (t) => lfo.setTempo(t),
    dispose() {
      lfo.dispose();
      input.disconnect();
      pan.disconnect();
    },
  };
}

// --- Compressor -------------------------------------------------------------------

const COMPRESSOR_MANIFEST: EffectManifest = {
  id: 'compressor',
  name: 'Compressor',
  params: [
    { key: 'threshold', label: 'Threshold', min: -60, max: 0, default: -18, defaultLink: 'linked' },
    { key: 'ratio', label: 'Ratio', min: 1, max: 20, default: 4, defaultLink: 'none' },
    { key: 'makeup', label: 'Makeup', min: 0, max: 4, default: 1.5, defaultLink: 'none' },
  ],
};

function createCompressor(ctx: BaseAudioContext): EffectInstance {
  const comp = new DynamicsCompressorNode(ctx, { threshold: -18, ratio: 4, knee: 6, attack: 0.005, release: 0.15 });
  const makeup = new GainNode(ctx, { gain: 1.5 });
  comp.connect(makeup);
  return {
    manifest: COMPRESSOR_MANIFEST,
    input: comp,
    output: makeup,
    setParam(key, v) {
      if (key === 'threshold') comp.threshold.value = v;
      else if (key === 'ratio') comp.ratio.value = v;
      else if (key === 'makeup') makeup.gain.value = v;
    },
    dispose() {
      comp.disconnect();
      makeup.disconnect();
    },
  };
}

// --- Reverb (convolution with a synthesized impulse) ------------------------

const REVERB_MANIFEST: EffectManifest = {
  id: 'reverb',
  name: 'Reverb',
  params: [{ key: 'decay', label: 'Decay', min: 0.1, max: 8, default: 2, defaultLink: 'linked' }],
};

/** Build a synthetic exponential-decay noise impulse response. */
function makeImpulse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const rate = ctx.sampleRate;
  const len = Math.max(1, Math.floor(seconds * rate));
  const buf = ctx.createBuffer(2, len, rate);
  for (let c = 0; c < 2; c++) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < len; i++) {
      // white noise × exponential decay (pseudo-random; deterministic seed-free)
      const noise = ((i * 9301 + 49297) % 233280) / 233280 - 0.5;
      data[i] = noise * 2 * Math.pow(1 - i / len, 2.5);
    }
  }
  return buf;
}

function createReverb(ctx: BaseAudioContext): EffectInstance {
  const input = new GainNode(ctx, { gain: 1 });
  const convolver = new ConvolverNode(ctx, { buffer: makeImpulse(ctx, 2) });
  input.connect(convolver);
  return {
    manifest: REVERB_MANIFEST,
    input,
    output: convolver,
    setParam(key, value) {
      if (key === 'decay') {
        convolver.buffer = makeImpulse(ctx, value);
      }
    },
    dispose() {
      input.disconnect();
      convolver.disconnect();
    },
  };
}

// --- Distortion (waveshaper) ------------------------------------------------

const DISTORTION_MANIFEST: EffectManifest = {
  id: 'distortion',
  name: 'Distortion',
  params: [{ key: 'drive', label: 'Drive', min: 0, max: 100, default: 20, defaultLink: 'linked' }],
};

function makeDistortionCurve(amount: number): Float32Array<ArrayBuffer> {
  const n = 1024;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const k = amount;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = ((3 + k) * x * 20 * (Math.PI / 180)) / (Math.PI + k * Math.abs(x));
  }
  return curve;
}

function createDistortion(ctx: BaseAudioContext): EffectInstance {
  const shaper = new WaveShaperNode(ctx, {
    curve: makeDistortionCurve(20),
    oversample: '2x',
  });
  return {
    manifest: DISTORTION_MANIFEST,
    input: shaper,
    output: shaper,
    setParam(key, value) {
      if (key === 'drive') {
        shaper.curve = makeDistortionCurve(value);
      }
    },
    dispose() {
      shaper.disconnect();
    },
  };
}

// --- Bitcrusher (waveshaper quantize approximation, native) -----------------

const BITCRUSHER_MANIFEST: EffectManifest = {
  id: 'bitcrusher',
  name: 'Bitcrusher',
  params: [{ key: 'bits', label: 'Bits', min: 1, max: 16, default: 8, defaultLink: 'linked' }],
};

function makeBitcrushCurve(bits: number): Float32Array<ArrayBuffer> {
  const n = 4096;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const levels = Math.pow(2, Math.max(1, bits));
  const step = 2 / levels;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.round(x / step) * step; // quantize amplitude
  }
  return curve;
}

function createBitcrusher(ctx: BaseAudioContext): EffectInstance {
  // Amplitude quantization via a waveshaper (native). Note: true sample-rate
  // reduction needs a worklet; bit-depth crush is well-approximated natively.
  const shaper = new WaveShaperNode(ctx, { curve: makeBitcrushCurve(8) });
  return {
    manifest: BITCRUSHER_MANIFEST,
    input: shaper,
    output: shaper,
    setParam(key, value) {
      if (key === 'bits') {
        shaper.curve = makeBitcrushCurve(Math.round(value));
      }
    },
    dispose() {
      shaper.disconnect();
    },
  };
}

const NOISE:EffectManifest={id:'sweep',name:'Noise sweep',params:[{key:'amount',label:'Sweep',min:0,max:1,default:0,defaultLink:'linked'}]}
function sweep(ctx:BaseAudioContext):EffectInstance{
 const input=new GainNode(ctx),output=new GainNode(ctx)
 input.connect(output)
 const audio=ctx.createBuffer(1,ctx.sampleRate*2,ctx.sampleRate),ch=audio.getChannelData(0)
 for(let i=0;i<ch.length;i++)ch[i]=Math.random()*2-1
 const noise=new AudioBufferSourceNode(ctx,{buffer:audio,loop:true}),filter=new BiquadFilterNode(ctx,{type:'bandpass',frequency:120,Q:2}),gain=new GainNode(ctx,{gain:0})
 noise.connect(filter).connect(gain).connect(output);noise.start()
 return {manifest:NOISE,input,output,setParam(_,value){filter.frequency.setTargetAtTime(120*70**value,ctx.currentTime,.025);gain.gain.setTargetAtTime(.22*value,ctx.currentTime,.025)},dispose(){noise.stop();noise.disconnect();filter.disconnect();gain.disconnect();input.disconnect();output.disconnect()}}
}
/** The built-in effect registry. */
export const BUILTIN_EFFECTS: RegisteredEffect[] = [
  { manifest: FILTER_MANIFEST, create: createFilter },
  { manifest: ECHO_MANIFEST, create: createEcho },
  { manifest: REVERB_MANIFEST, create: createReverb },
  { manifest: DISTORTION_MANIFEST, create: createDistortion },
  { manifest: BITCRUSHER_MANIFEST, create: createBitcrusher },
  { manifest: FLANGER_MANIFEST, create: createFlanger },
  { manifest: PHASER_MANIFEST, create: createPhaser },
  TREMOLO,
  GATE,
  { manifest: AUTOPAN_MANIFEST, create: createAutopan },
  { manifest: COMPRESSOR_MANIFEST, create: createCompressor },
  {manifest:TAPE,create:ctx=>createEcho(ctx,true)},
  {manifest:NOISE,create:sweep},
];

export function getEffect(id: string): RegisteredEffect | undefined {
  return BUILTIN_EFFECTS.find((e) => e.manifest.id === id);
}
