// Inspect the encoded output, separately from the decoded-deck rehearsal.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
const set = JSON.parse(readFileSync(join(dir, 'set.json'), 'utf8'));
const sr = 44100;
const decoder = spawn(
  'ffmpeg',
  [
    '-v',
    'error',
    '-i',
    join(dir, 'Club set.mp3'),
    '-f',
    'f32le',
    '-ar',
    String(sr),
    '-ac',
    '2',
    '-',
  ],
  { stdio: ['ignore', 'pipe', 'inherit'] },
);
const done = once(decoder, 'exit');
let carry = Buffer.alloc(0),
  samples = 0,
  power = 0,
  peak = 0,
  clipped = 0,
  quiet = 0,
  longestQuiet = 0;
const windows = [];
for await (const chunk of decoder.stdout) {
  const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
  const size = bytes.length - (bytes.length % 4);
  for (let i = 0; i < size; i += 4) {
    const sample = bytes.readFloatLE(i);
    if (!Number.isFinite(sample)) throw Error('Invalid PCM');
    power += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
    if (Math.abs(sample) >= 1) clipped++;
    samples++;
    if (samples % (sr / 5) === 0) {
      const rms = 10 * Math.log10(power / (sr / 5) + 1e-12);
      windows.push(rms);
      power = 0;
      quiet = rms < -60 ? quiet + 1 : 0;
      longestQuiet = Math.max(longestQuiet, quiet);
    }
  }
  carry = bytes.subarray(size);
}
if ((await done)[0] || carry.length || samples !== Math.round(set.seconds * sr) * 2)
  throw Error('Encoded duration mismatch');
const round = (x) => Math.round(x * 100) / 100;
const level = (a, b) => {
  const segment = windows.slice(Math.max(0, Math.round(a * 10)), Math.round(b * 10));
  if (!segment.length) throw Error('Missing analysis window');
  return 10 * Math.log10(segment.reduce((p, v) => p + 10 ** (v / 10), 0) / segment.length);
};
const transitions = set.log.slice(1).map((t) => {
  const a = t.start,
    b = a + t.seconds;
  const delta = level(b, b + 4) - level(a - 4, a);
  const dip = Math.min(level(a, a + 2), level(b - 2, b)) - level((a + b) / 2 - 1, (a + b) / 2 + 1);
  return {
    start: round(a),
    mode: t.mode,
    levelChangeDb: round(delta),
    midpointDipDb: round(dip),
    review: Math.abs(delta) > 5 || dip > 4,
  };
});
const report = {
  seconds: samples / (2 * sr),
  samplePeakDb: round(20 * Math.log10(peak)),
  clippedSamples: clipped,
  longestQuietSeconds: longestQuiet / 10,
  transitions,
};
writeFileSync(join(dir, 'recording.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
