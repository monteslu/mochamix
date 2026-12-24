import { deck, DeckKeys as D, type ControlBus } from '@dj/control-bus';
import type { Candidate } from './smart-dj.js';
import { getDeckTrack, setDeckTrack } from './deck-state.js';
import { getDeckAudio, type DeckAudio } from './deck-audio.js';
import { barStarts, autoCues, rmsRange } from './auto-cues.js';
export type Rule = {
  name: string;
  query: string;
  min: number;
  max: number;
  rating: number;
  stems: boolean;
  color: string;
  favorite: boolean;
  scope?: string;
};
export const empty: Rule = {
  name: '',
  query: '',
  min: 0,
  max: 300,
  rating: 0,
  stems: false,
  color: '#40ceab',
  favorite: false,
};
export function matches(t: Candidate, r: Rule) {
  const text = [
    t.filename,
    t.artist,
    t.title,
    t.genre,
    t.key,
    t.bpm >= 135 ? 'fast' : t.bpm >= 100 ? 'mid' : t.bpm ? 'slow' : 'unknown',
    t.stemPath ? 'stems' : '',
  ]
    .join(' ')
    .toLowerCase();
  return (
    r.query
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .every((w) => text.includes(w)) &&
    t.bpm >= r.min &&
    t.bpm <= r.max &&
    t.rating >= r.rating &&
    (!r.stems || !!t.stemPath)
  );
}
// Browser upload and playlist IDs are session-local. Never attach a saved
// jump, mute, request or transition to a different upload after reload.
const session = new Map<string, string>();
function transient(key: string) {
  return (
    key === 'automation' ||
    (typeof window !== 'undefined' &&
      !window.dj?.booth &&
      /^(marks\/|pair\/|reserve$|source$|pin$)/.test(key))
  );
}
export function saved<T>(key: string, fallback: T): T {
  try {
    return (
      JSON.parse(
        (transient(key) ? session.get(key) : localStorage.getItem('booth/' + key)) ?? 'null',
      ) ?? fallback
    );
  } catch {
    return fallback;
  }
}
export function save(key: string, value: unknown) {
  if (transient(key)) session.set(key, JSON.stringify(value));
  else localStorage.setItem('booth/' + key, JSON.stringify(value));
}
export type Mark = { at: number; label: string; action?: string; end?: number; locked?: boolean };
export type Plan = { out: number; into: number; seconds: number; strategy?: 'natural' | 'smart' };
export function pair(a: number, b: number) {
  const x = getDeckTrack(a).libraryId,
    y = getDeckTrack(b).libraryId;
  return x && y ? saved<Plan | null>('pair/' + x + '/' + y, null) : null;
}
export function marks(d: number) {
  return saved<Mark[]>('marks/' + getDeckTrack(d).libraryId, getDeckAudio(d)?.sections ?? []);
}
export function bars(bus: ControlBus, d: number) {
  const a = getDeckAudio(d),
    g = deck(d + 1);
  return a
    ? barStarts(
        a.frames,
        getDeckTrack(d).downbeatFrames,
        bus.get(g, D.fileBpm),
        bus.get(g, D.firstBeatFrame),
        a.sampleRate,
      )
    : [];
}
export function sections(bus: ControlBus, d: number) {
  const a = getDeckAudio(d),
    starts = bars(bus, d);
  if (!a || !starts.length) return [];
  const result: Mark[] = autoCues({
    bars: starts,
    frames: a.frames,
    energy: a.stems?.[0] ?? a.mix,
    vocals: a.stems?.[3] ?? null,
  })
    .map((c) => ({ at: c.frame / a.sampleRate, label: c.label }))
    .sort((a, b) => a.at - b.at);
  const phrases = starts.filter((_, i) => i % 8 === 0);
  const levels = phrases.map((x, i) => rmsRange(a.mix, x, phrases[i + 1] ?? a.frames));
  const peak = Math.max(...levels);
  for (let i = 1; i < phrases.length; i++) {
    const at = phrases[i]! / a.sampleRate;
    if (result.some((m) => Math.abs(m.at - at) < 1)) continue;
    const vocal = a.stems && rmsRange(a.stems[3]!, phrases[i]!, phrases[i + 1] ?? a.frames) > 0.02;
    const label =
      levels[i]! < peak * 0.5
        ? 'Break'
        : vocal
          ? levels[i]! > peak * 0.85
            ? 'Chorus'
            : 'Verse'
          : levels[i + 1]! > levels[i]! * 1.25
            ? 'Build'
            : 'Groove';
    result.push({ at, label });
  }
  return result.sort((a, b) => a.at - b.at);
}
export type Anchor = { startSec: number; bpm: number; beatInBar?: number };
export function variableBars(grid: Anchor[], a: Pick<DeckAudio, 'frames' | 'sampleRate'>) {
  const sorted = grid
      .filter((x) => x.bpm >= 20 && x.bpm <= 400 && x.startSec >= 0)
      .sort((x, y) => x.startSec - y.startSec),
    frames: number[] = [];
  sorted.forEach((m, i) => {
    const end = Math.min(a.frames / a.sampleRate, sorted[i + 1]?.startSec ?? Infinity),
      beat = 60 / m.bpm;
    for (
      let t = m.startSec + ((5 - (m.beatInBar || 1)) % 4) * beat;
      t < end - 0.0001;
      t += beat * 4
    )
      frames.push(Math.round(t * a.sampleRate));
  });
  return Int32Array.from(frames);
}
export function trim(a: DeckAudio, tag?: { db: number; peak?: number }) {
  const rms = rmsRange(a.mix, 0, a.frames);
  const gain = Number.isFinite(tag?.db) ? 10 ** (tag!.db / 20) : rms > 0 ? 0.126 / rms : 1;
  return Math.min(2, Math.max(0.125, gain), tag?.peak ? 0.99 / tag.peak : 2);
}
export async function restorePrep(
  engine: import('@dj/audio-engine').Engine,
  bus: ControlBus,
  d: number,
  id?: number | null,
) {
  const a = getDeckAudio(d);
  if (!a) return;
  const enabled = saved('normalize', false);
  const [gain, grid] = id
    ? await Promise.all([
        enabled ? window.dj.settingsGet('gain:' + id) : null,
        window.dj.settingsGet('grid:' + id),
      ])
    : [];
  if (getDeckAudio(d) !== a) return;
  if (enabled) bus.set(deck(d + 1), D.pregain, trim(a, gain ? JSON.parse(gain) : undefined));
  if (grid) {
    const anchors: Anchor[] = JSON.parse(grid),
      b = variableBars(anchors, a);
    if (b.length) {
      setDeckTrack(d, { downbeatFrames: b });
      engine.setBeatMap(d, b);
      bus.set(deck(d + 1), D.fileBpm, anchors[0]!.bpm);
      bus.set(deck(d + 1), D.firstBeatFrame, Math.round(anchors[0]!.startSec * a.sampleRate));
      return true;
    }
  }
  return false;
}
export function bestPreview(a: DeckAudio) {
  const length = Math.floor(a.sampleRate * 8);
  let best = 0,
    level = -1;
  for (let i = 0; i < Math.max(1, a.frames - length); i += length) {
    const v = rmsRange(a.mix, i, i + length);
    if (v > level) {
      best = i;
      level = v;
    }
  }
  return best / a.sampleRate;
}
export function learnedOffset(samples: number[]) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0);
}

export async function scopeIds(rule: Rule | null) {
  if (!rule?.scope) return null;
  const [kind, id] = rule.scope.split('/');
  const rows =
    kind === 'crate'
      ? await window.dj.libraryCrateTracks(Number(id))
      : await window.dj.libraryPlaylistTracks(Number(id));
  return new Set(rows.map((r) => r.id));
}
