// Render Cheerion club arrangements with the same set planner and transition checks as the decks.
// Usage: node scripts/club-set.mjs /absolute/path/to/manifest.json /new/output/folder
import { build } from 'esbuild';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const [manifest, dest] = process.argv.slice(2);
const { songs, brief } = JSON.parse(readFileSync(manifest, 'utf8'));
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer/director.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { planSet, rehearse, compatible } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);
const sr = 44100;
const pool = songs.map((t, id) => {
  if (!(t.bpm >= 60 && t.bpm <= 200)) throw Error('Missing or invalid BPM');
  return { ...t, id, duration: (192 * 240) / t.bpm };
});
const plan = planSet(pool, brief, { songs: {}, pairs: {} }, 32);
// Keep the planned opener and minimize jumps across the whole set. A greedy
// harmonic pick can otherwise strand a slow track at the very end of a build.
const selection = plan.set.map((e) => pool[e.id]);
if (selection.length < 2 || selection.length > 15)
  throw Error('Choose a program of 2 to 15 tracks');
const edges = selection.map((t) =>
  selection.map((u) => ({ step: 100 * Math.log(u.bpm / t.bpm), match: compatible(t.key, u.key) })),
);
const cache = new Map();
function route(mask, current, slot) {
  if (slot === selection.length) return { cost: 0 };
  const key = mask * 16 + current;
  if (cache.has(key)) return cache.get(key);
  const stage = plan.set[slot].stage;
  const target = { steady: 0, ease: -3, build: 3 }[stage];
  let best = { cost: Infinity };
  for (let next = 1; next < selection.length; next++) {
    if (mask & (1 << next)) continue;
    const { step, match } = edges[current][next];
    const tail = route(mask | (1 << next), next, slot + 1);
    const cost = tail.cost + (step - target) ** 2 + (match ? 0 : 8);
    if (cost < best.cost) best = { cost, next, tail };
  }
  cache.set(key, best);
  return best;
}
const order = [selection[0]];
for (let edge = route(1, 0, 1); edge.tail; edge = edge.tail) order.push(selection[edge.next]);

const target = Math.round(brief.minutes * 60 * sr);
const frames = (track, bars) => Math.round((sr * 240 * bars) / track.bpm);
// Choose whole 8 or 16 bar overlaps and an opening pickup. Distribute residual frames
// over the drum blends. No time scaling of vocal or harmonic passages.
let best = Infinity,
  spans,
  skip;
for (let bits = 0; bits < 2 ** (order.length - 1); bits++) {
  const candidate = order.slice(1).map((t, i) => (bits & (1 << i) ? 16 : 8));
  const total = order.reduce(
    (n, t, i) =>
      n +
      frames(t, 192) -
      (i
        ? frames(t, 16) +
          frames(order[i - 1], 16) -
          (2 * candidate[i - 1] * 240 * sr) / (t.bpm + order[i - 1].bpm)
        : 0),
    0,
  );
  for (let intro = 0; intro <= 12; intro += 4) {
    const error = Math.abs(total - frames(order[0], intro) - target);
    if (error < best) {
      best = error;
      spans = candidate;
      skip = intro;
    }
  }
}
const lengths = order.map(
  (t, i) => frames(t, 192) - frames(t, 16) - frames(t, i === 0 ? skip : 16),
);
lengths[lengths.length - 1] += frames(order.at(-1), 16);
const available = target - lengths.reduce((a, b) => a + b, 0);
const natural = spans.map((s, i) => (2 * s * 240 * sr) / (order[i].bpm + order[i + 1].bpm));
const scale = available / natural.reduce((a, b) => a + b, 0);
if (Math.abs(scale - 1) > 0.04)
  throw Error('Duration outside the range of these drum handles. Adjust the set length.');
function decode(t) {
  const bytes = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      resolve(dirname(manifest), t.file),
      '-ar',
      String(sr),
      '-ac',
      '2',
      '-f',
      'f32le',
      '-',
    ],
    { maxBuffer: 300 * 1024 * 1024 },
  );
  const data = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  if (Math.abs(data.length / 2 - frames(t, 192)) > 2)
    throw Error('Expected a 192-bar Cheerion mix at its native tempo');
  const audio = new Float32Array(frames(t, 192) * 2);
  audio.set(data.subarray(0, audio.length));
  return audio;
}
function deck(data) {
  const mix = [0, 1].map((c) =>
    Float32Array.from({ length: data.length / 2 }, (_, i) => data[2 * i + c]),
  );
  return { mix, frames: data.length / 2, sampleRate: sr, stems: null };
}
function blend(a, b, n, bpm, next, mode) {
  const output = new Float32Array(n * 2);
  function sample(buf, q, c) {
    const at = Math.max(0, Math.min(buf.length / 2 - 1, q * (buf.length / 2 - 1)));
    const i = Math.floor(at),
      x = at - i;
    return buf[2 * i + c] * (1 - x) + buf[Math.min(buf.length - 2, 2 * i + 2) + c] * x;
  }
  let peak = 0,
    energy = 0;
  for (let i = 0; i < n; i++) {
    const x = i / n;
    // Cubic time map matches the original beat rates at both ends.
    const q =
      x * x * (3 - 2 * x) +
      ((x * (1 - x) * n) / ((a.length / 2) * bpm)) * (bpm * (1 - x) - next * x);
    const gain = 0.5 - 0.5 * Math.cos(Math.PI * x);
    let outgoing = q,
      wet = 1;
    const beats = (((q * a.length) / 2 / sr) * bpm) / 60;
    const phase = beats - Math.floor((((a.length / 2 / sr) * bpm) / 60) * 0.625 + 0.01);
    if (mode === 'roll' && phase >= 0 && phase < 2) {
      outgoing -= ((phase - (phase % 0.5)) * 60 * sr) / bpm / (a.length / 2);
      wet = Math.min(1, Math.min(phase % 0.5, 0.5 - (phase % 0.5)) * 40);
    }
    if (mode === 'scratch' && phase >= 0 && phase < 1)
      outgoing -= (0.22 * (1 - Math.cos(2 * Math.PI * phase)) * 60 * sr) / bpm / (a.length / 2);
    for (let c = 0; c < 2; c++) {
      const y =
        (wet * sample(a, outgoing, c) + (1 - wet) * sample(a, q, c)) * (1 - gain) +
        sample(b, q, c) * gain;
      output[i * 2 + c] = y;
      peak = Math.max(peak, Math.abs(y));
      energy += y * y;
    }
  }
  // Correct a hollow midpoint only when measured against both ends of this blend.
  // Preserve the endpoints and reserve room for the codec.
  const size = Math.min(sr * 4, Math.floor(n / 2));
  const power = (start) => {
    let total = 1e-10;
    for (let j = start; j < start + size; j++) total += output[j] ** 2;
    return total;
  };
  const edge = Math.min(power(0), power(output.length - size));
  const middle = power(n - Math.floor(size / 2));
  const lift = Math.max(
    0,
    Math.min(
      2.75,
      10 * Math.log10(edge / middle) - 0.75,
      20 * Math.log10(0.95 / Math.max(peak, 1e-8)),
    ),
  );
  if (lift > 0) {
    peak = energy = 0;
    for (let i = 0; i < n; i++) {
      const factor = 1 + (10 ** (lift / 20) - 1) * Math.sin((Math.PI * i) / n) ** 2;
      for (let c = 0; c < 2; c++) {
        const value = (output[i * 2 + c] *= factor);
        peak = Math.max(peak, Math.abs(value));
        energy += value * value;
      }
    }
  }
  return { output, lift, peak, rmsDb: 10 * Math.log10(energy / (2 * n) + 1e-12) };
}
mkdirSync(dest);
const file = join(dest, 'Club set.mp3');
const encoder = spawn(
  'ffmpeg',
  [
    '-v',
    'error',
    '-f',
    'f32le',
    '-ac',
    '2',
    '-ar',
    String(sr),
    '-i',
    '-',
    '-af',
    'volume=-2dB,afade=t=in:d=0.03,afade=t=out:st=' + (target / sr - 2) + ':d=2',
    '-b:a',
    '256k',
    file,
  ],
  { stdio: ['pipe', 'inherit', 'inherit'] },
);
const done = once(encoder, 'exit');
let position = 0,
  tail;
const log = [];
async function write(data) {
  if (!encoder.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength)))
    await once(encoder.stdin, 'drain');
  position += data.length / 2;
}
try {
  for (const [i, t] of order.entries()) {
    const data = decode(t);
    const item = {
      title: t.title,
      artist: t.artist,
      file: t.file,
      bpm: t.bpm,
      start: position / sr,
      stage: plan.set[i].stage,
    };
    if (i) {
      const bars = spans[i - 1],
        prior = order[i - 1];
      const a = tail.subarray(0, 2 * frames(prior, bars)),
        b = data.subarray(2 * (frames(t, 16) - frames(t, bars)), 2 * frames(t, 16));
      const [check] = rehearse(
        deck(a),
        deck(b),
        0,
        [0],
        Math.min(a.length, (b.length * t.bpm) / prior.bpm) / (2 * sr),
        prior.bpm / t.bpm,
      );
      if (!check || check.silent) throw Error('Unsafe entry');
      const n =
        i === order.length - 1
          ? target - position - lengths[i]
          : Math.round(natural[i - 1] * scale);
      const mode = brief.creative ? ['roll', 'smooth', 'scratch'][i % 3] : 'smooth';
      const render = blend(a, b, n, prior.bpm, t.bpm, mode);
      if (render.peak > 1 || render.rmsDb < -45) throw Error('Check transition ' + i);
      Object.assign(item, {
        mode,
        bars,
        seconds: n / sr,
        check,
        liftDb: render.lift,
        peak: render.peak,
        rmsDb: render.rmsDb,
      });
      await write(render.output);
    }
    item.drop = (position + frames(t, i ? 32 : 48 - skip)) / sr;
    const start = frames(t, i ? 16 : skip);
    await write(data.subarray(2 * start, 2 * (start + lengths[i])));
    tail = data.slice(-2 * frames(t, 16));
    log.push(item);
  }
  if (position !== target) throw Error('Frame count mismatch');
} finally {
  encoder.stdin.end();
}
if ((await done)[0] !== 0) throw Error('Encoding failed');
writeFileSync(
  join(dest, 'set.json'),
  JSON.stringify({ brief, skip, seconds: position / sr, log }, null, 2),
);
