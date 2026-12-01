/**
 * Next-track suggestions ("Radar"): rank library tracks as a follow-up to a seed track,
 * locally, from what the library already knows. Pure scoring; LibraryDb feeds it rows and
 * the DJ's own history transitions.
 *
 *   key      harmonic fit on the Camelot wheel (same / relative / +-1 / energy boost +2)
 *   tempo    BPM distance, allowing half/double time; within ~3% scores full
 *   history  how often the DJ has played this right after the seed (strong signal)
 *   genre    same genre
 *   rating   a small nudge for rated tracks
 */

import type { TrackRow } from './types.js';

export interface Suggestion {
  track: TrackRow;
  score: number;
  /** Short reasons for the UI ("key 8A→9A", "126 BPM", "played after it 3×"). */
  why: string[];
}

function camelot(k: string | null): { n: number; l: 'A' | 'B' } | null {
  const m = k ? /^(\d{1,2})([AB])$/i.exec(k.trim()) : null;
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 12 ? { n, l: m[2]!.toUpperCase() as 'A' | 'B' } : null;
}

/** 0..1 harmonic compatibility between two Camelot keys (pure). */
export function keyScore(a: string | null, b: string | null): number {
  const x = camelot(a);
  const y = camelot(b);
  if (!x || !y) return 0.4; // unknown: neutral
  const d = (((y.n - x.n) % 12) + 12) % 12; // steps clockwise
  if (x.l === y.l) {
    if (d === 0) return 1;
    if (d === 1 || d === 11) return 0.9;
    if (d === 2) return 0.6; // +2: energy boost
    if (d === 7) return 0.5; // +7 (a semitone up)
    return 0;
  }
  return d === 0 ? 0.85 : 0; // relative major/minor
}

/** 0..1 tempo fit, half/double aware (pure). */
export function tempoScore(a: number, b: number): number {
  if (!(a > 0) || !(b > 0)) return 0.4;
  const ratio = Math.min(...[b / a, (b * 2) / a, b / (a * 2)].map((r) => Math.abs(Math.log2(r))));
  const pct = (Math.pow(2, ratio) - 1) * 100;
  if (pct <= 3) return 1;
  if (pct >= 12) return 0;
  return 1 - (pct - 3) / 9;
}

export function rankSuggestions(
  seed: TrackRow,
  candidates: readonly TrackRow[],
  playedAfter: ReadonlyMap<number, number>,
  limit = 30,
): Suggestion[] {
  const out: Suggestion[] = [];
  for (const t of candidates) {
    if (t.id === seed.id) continue;
    const k = keyScore(seed.key, t.key);
    const bp = tempoScore(seed.bpm, t.bpm);
    if (k === 0 && bp === 0) continue;
    const hist = playedAfter.get(t.id) ?? 0;
    const genre = seed.genre && t.genre && seed.genre.toLowerCase() === t.genre.toLowerCase() ? 1 : 0;
    const score = 0.35 * k + 0.35 * bp + 0.18 * Math.min(1, hist / 3) + 0.08 * genre + 0.04 * ((t.rating ?? 0) / 5);
    const why: string[] = [];
    if (k >= 0.85 && t.key) why.push(`key ${seed.key ?? '?'}→${t.key}`);
    if (bp >= 0.8 && t.bpm > 0) why.push(`${Math.round(t.bpm)} BPM`);
    if (hist) why.push(`played after it ${hist}×`);
    if (genre) why.push(t.genre!);
    out.push({ track: t, score, why });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Set planner: order `pool` into a set. Starts from `startId` (else the slowest track, so
 * the set can build), then repeatedly takes the best-scoring follow-up (key, tempo, the
 * DJ's history), with a nudge toward the same or slightly higher tempo so energy rises.
 * Stops at `maxTracks` or `maxMinutes`. Pure over the rows + a history lookup.
 */
export function planSet(
  pool: readonly TrackRow[],
  playedAfter: (id: number) => ReadonlyMap<number, number>,
  opts: { startId?: number; maxTracks?: number; maxMinutes?: number } = {},
): TrackRow[] {
  const left = new Map(pool.map((t) => [t.id, t]));
  const first =
    (opts.startId != null ? left.get(opts.startId) : undefined) ??
    [...left.values()].filter((t) => t.bpm > 0).sort((a, b) => a.bpm - b.bpm)[0] ??
    [...left.values()][0];
  if (!first) return [];
  const out: TrackRow[] = [first];
  left.delete(first.id);
  let minutes = (first.duration ?? 0) / 60;
  const maxTracks = opts.maxTracks ?? Infinity;
  const maxMinutes = opts.maxMinutes ?? Infinity;
  while (left.size && out.length < maxTracks && minutes < maxMinutes) {
    const cur = out[out.length - 1]!;
    const ranked = rankSuggestions(cur, [...left.values()], playedAfter(cur.id), left.size);
    let pick = ranked[0]?.track;
    let bestScore = -Infinity;
    for (const r of ranked) {
      const rising = cur.bpm > 0 && r.track.bpm >= cur.bpm * 0.995 && r.track.bpm <= cur.bpm * 1.06 ? 0.08 : 0;
      if (r.score + rising > bestScore) {
        bestScore = r.score + rising;
        pick = r.track;
      }
    }
    // nothing compatible left: continue with the closest tempo so the set does not stop
    pick ??= [...left.values()].sort((a, b) => Math.abs(a.bpm - cur.bpm) - Math.abs(b.bpm - cur.bpm))[0]!;
    out.push(pick);
    left.delete(pick.id);
    minutes += (pick.duration ?? 0) / 60;
  }
  return out;
}
