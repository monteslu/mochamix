import { crossfaderGainForChannel, orientationFromValue } from '@dj/audio-engine';
import { areKeysCompatible, parseAnyKey } from '@dj/analysis';
import type { Candidate, Energy } from './smart-dj.js';
import type { DeckAudio } from './deck-audio.js';
import { vocalOverlap } from './smart-dj.js';
import type { Mark } from './preparation.js';
export type Brief = {
  minutes: number;
  venue: string;
  crowd: string;
  curve: Energy[];
  creative?: boolean;
};
export type ProgramTrack = Candidate & { duration?: number | null };
export type Taste = Partial<Record<'funk' | 'variation' | 'bass' | 'drop', number>>;
export type Memory = {
  shared?: Taste;
  songs: Record<string, number>;
  pairs: Record<string, number>;
  genres?: Record<string, number>;
};
export type Direction = {
  op: 'plan' | 'queue' | 'feedback' | 'rehearse' | 'status' | 'reset';
  brief?: Brief;
  rating?: number;
  energy?: Energy;
};
export const identity = (t: ProgramTrack) => JSON.stringify([t.artist, t.title || t.filename]);
export function planSet(
  pool: ProgramTrack[],
  brief: Brief,
  memory: Memory,
  fade: number,
  seed?: ProgramTrack,
  heard = new Set<number>(),
) {
  if (
    !(brief.minutes >= 1 && brief.minutes <= 720) ||
    !brief.curve.length ||
    brief.curve.some((x) => !['build', 'steady', 'ease'].includes(x))
  )
    throw Error('Choose 1 to 720 minutes and an energy curve');
  const tokens = (brief.crowd + ' ' + brief.venue)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
  const base = /club|bike|rave|dance/.test(brief.venue.toLowerCase())
    ? 128
    : /lounge|dinner|cafe/.test(brief.venue.toLowerCase())
      ? 100
      : 115;
  const used = new Set(heard),
    set = [];
  let seconds = 0,
    prior = seed;
  if (prior) used.add(prior.id);
  const goal = brief.minutes * 60;
  while (seconds < goal && set.length < 500) {
    const stage =
      brief.curve[
        Math.min(brief.curve.length - 1, Math.floor((seconds / goal) * brief.curve.length))
      ]!;
    const target = (prior?.bpm || base) * { ease: 0.96, steady: 1, build: 1.045 }[stage];
    let best: ProgramTrack | undefined,
      score = -Infinity;
    for (const t of pool) {
      if (used.has(t.id) || !(t.duration && t.duration > 1)) continue;
      const name = identity(t),
        meta = (name + ' ' + t.genre).toLowerCase();
      const style = tokens.some((x) => meta.includes(x));
      const harmonic =
        prior && areKeysCompatible(parseAnyKey(prior.key ?? ''), parseAnyKey(t.key ?? ''));
      const shared = memory.shared;
      const bias =
        (/funk|disco|groove/.test(meta) ? (shared?.funk ?? 0) * 0.2 : 0) +
        (prior && prior.artist === t.artist ? -(shared?.variation ?? 0) * 0.2 : 0) +
        (stage === 'build' && t.bpm > target ? (shared?.drop ?? 0) * 0.12 : 0) +
        (harmonic ? (shared?.bass ?? 0) * 0.08 : 0);
      const taste =
        (memory.songs[name] ?? 0) +
        (memory.genres?.[JSON.stringify(t.genre?.toLowerCase())] ?? 0) * 0.55 +
        (prior ? (memory.pairs[identity(prior) + name] ?? 0) : 0);
      const fit = t.bpm ? Math.max(-1, 1 - Math.abs(t.bpm / target - 1) * 7) : 0;
      const value =
        fit +
        bias +
        Number(style) * 0.65 +
        (harmonic ? 0.35 : 0) +
        Math.tanh(taste) * 0.6 +
        (t.rating || 0) * 0.04 -
        (prior?.artist && t.artist === prior.artist ? 0.15 : 0);
      if (value > score) {
        score = value;
        best = t;
      }
    }
    if (!best) break;
    const start = Math.max(0, seconds - Math.min(Math.max(0, fade), seconds, best.duration! * 0.5));
    set.push({ id: best.id, title: best.title, bpm: best.bpm, start, stage });
    seconds = start + best.duration!;
    prior = best;
    used.add(best.id);
  }
  return { set, seconds, shortfall: Math.max(0, goal - seconds) };
}

type Strip = { gain: number; orientation: number };
export interface RehearsalMixer {
  outgoing: Strip;
  incoming: Strip;
  side: number;
  curve: number;
  reverse: boolean;
}

// Quantize automatic entries only. Fixed pairs and variable grids bypass this.
export function gridEntries(entries: number[], first: number, bpm: number, latest: number) {
  const beat = 60 / bpm;
  if (!(beat > 0 && Number.isFinite(beat) && first >= 0 && first <= latest)) return entries;
  const result = new Set<number>([first]);
  for (const at of entries) {
    const snapped = first + Math.round((at - first) / beat) * beat;
    if (snapped >= 0 && snapped <= latest) result.add(snapped);
  }
  return [...result];
}

// Compare candidate entries using decoded samples only. Never touch the live transport.
export function rehearse(
  a: DeckAudio,
  b: DeckAudio,
  out: number,
  entries: number[],
  duration: number,
  ratio = 1,
  phrase?: { bar: number; first: number },
  mixer?: RehearsalMixer,
) {
  const sample = (d: DeckAudio, s: number, c: number) =>
    (d.mix[c] ?? d.mix[0])?.[Math.floor(s * d.sampleRate)] ?? 0;
  // Share the live engine's crossfader law. Precompute once for all candidates.
  const count = Math.max(256, Math.min(64000, Math.floor(duration * 4000)));
  const gains = (strip: Strip | undefined, fallback: number) => {
    const side = mixer?.side ?? -1;
    const orientation = orientationFromValue(strip?.orientation ?? fallback);
    const gain = strip?.gain ?? 1;
    const table = new Float32Array(1025);
    for (let i = 0; i < table.length; i++)
      table[i] =
        gain *
        crossfaderGainForChannel(
          orientation,
          side * (1 - (2 * i) / 1024),
          mixer?.curve ?? 0.5,
          mixer?.reverse ?? false,
        );
    return table;
  };
  const send = gains(mixer?.outgoing, 0),
    receive = gains(mixer?.incoming, 2);
  const blocked = send[0]! < 1e-6 || receive[1024]! < 1e-6;
  const tests = [...new Set(entries)]
    .filter((x) => x >= 0 && x + duration * ratio <= b.frames / b.sampleRate + 0.01)
    .slice(0, 12);
  return tests
    .map((into) => {
      let peak = 0,
        quiet = 0,
        level = 0,
        late = 0,
        early = 0,
        rawLate = 0,
        middle = 0,
        middleN = 0,
        lateN = 0,
        earlyN = 0;
      let maxTrim = 10 ** (6 / 20);
      for (let j = 0; j < count; j++) {
        const x = j / count,
          t = duration * x;
        for (let c = 0; c < 2; c++) {
          const before = sample(a, out + t, c),
            after = sample(b, into + t * ratio, c);
          const k = Math.round(x * 1024);
          const left = before * send[k]!,
            right = after * receive[k]!;
          const y = left + right;
          // Bound a suggested increase against both the blend and the incoming
          // deck alone. Don't rely on phase cancellation to create headroom.
          if (Math.abs(right) > 1e-6)
            maxTrim = Math.min(maxTrim, Math.max(0, 0.99 - Math.abs(left)) / Math.abs(right));
          if (Math.abs(after) > 1e-6 && receive[1024]! > 0)
            maxTrim = Math.min(maxTrim, 0.99 / (Math.abs(after) * receive[1024]!));
          peak = Math.max(peak, Math.abs(y));
          level += y * y;
          if (x >= 0.75) {
            rawLate += after * after;
            late += (after * receive[1024]!) ** 2;
            lateN++;
          }
          if (x < 0.25) {
            early += (before * send[0]!) ** 2;
            earlyN++;
          }
          if (x >= 0.4 && x < 0.6) {
            middle += y * y;
            middleN++;
          }
          if (Math.abs(y) < 0.0001) quiet++;
        }
      }
      const clash = !!(a.stems && b.stems && vocalOverlap(a, b, out, into, duration, 1, ratio));
      // A muted strip must never cause Auto DJ to discard a good track.
      const silent = rawLate / lateN < 1e-9;
      const startPower = early / earlyN,
        endPower = late / lateN;
      const deltaDb = 10 * Math.log10((endPower + 1e-12) / (startPower + 1e-12));
      const dipDb = Math.max(
        0,
        10 * Math.log10((Math.min(startPower, endPower) + 1e-12) / (middle / middleN + 1e-12)),
      );
      const trimDb =
        blocked || silent || startPower < 1e-9 || maxTrim <= 0
          ? null
          : Math.max(-6, Math.min(-deltaDb, 20 * Math.log10(maxTrim)));
      const bars = phrase && phrase.bar > 0 ? (into - phrase.first) / phrase.bar / 8 : 0;
      const offset = Math.abs(bars - Math.round(bars));
      const risk =
        (blocked ? 100 : 0) +
        Math.max(0, dipDb - 3) * 0.08 +
        offset * 0.5 +
        Math.max(0, Math.abs(deltaDb) - 4) * 0.05 +
        (silent ? 100 : 0) +
        Math.max(0, peak - 1) * 3 +
        quiet / (2 * count) +
        (clash ? 1 : 0);
      return {
        into,
        silent,
        clash,
        peak,
        deltaDb,
        dipDb,
        trimDb,
        blocked,
        score: Math.max(0, Math.round(100 - 40 * risk)),
        rms: Math.sqrt(level / (2 * count)),
        risk,
      };
    })
    .sort((x, y) => x.risk - y.risk);
}
export function phraseProfile(marks: Mark[]) {
  return marks.map((m, i) => ({
    at: m.at,
    section: m.label,
    seconds: marks[i + 1] ? marks[i + 1]!.at - m.at : null,
    role: /drop|chorus|hook/i.test(m.label)
      ? 'release'
      : /build|rise/i.test(m.label)
        ? 'tension'
        : /break|intro|outro/i.test(m.label)
          ? 'space'
          : 'groove',
  }));
}
export function phaseMiss(a: number, b: number) {
  const diff = a - b;
  return Math.abs(diff - Math.round(diff)) > 0.18;
}

// Eight-bar energy windows. Use bounded stereo sampling even for long recordings.
export function dynamics(d: DeckAudio, bpm: number) {
  const span = bpm > 0 ? 1920 / bpm : 16;
  const windows = [];
  let previous: number | undefined;
  for (let i = 0; i < 256 && i * span * d.sampleRate < d.frames; i++) {
    const start = Math.round(i * span * d.sampleRate),
      end = Math.min(d.frames, Math.round((i + 1) * span * d.sampleRate));
    let power = 0,
      count = 0;
    for (let j = start; j < end; j += Math.max(1, Math.floor((end - start) / 1024))) {
      for (const channel of d.mix) {
        power += (channel[j] ?? 0) ** 2;
        count++;
      }
    }
    const db = Math.round(100 * Math.log10(Math.max(1e-10, power / Math.max(count, 1)))) / 10;
    windows.push({
      at: i * span,
      db,
      change: previous == null ? 0 : Math.round((db - previous) * 10) / 10,
    });
    previous = db;
  }
  return windows;
}

export function compatible(a: string | null, b: string | null) {
  const left = parseAnyKey(a ?? ''),
    right = parseAnyKey(b ?? '');
  return !!left && !!right && areKeysCompatible(left, right);
}
