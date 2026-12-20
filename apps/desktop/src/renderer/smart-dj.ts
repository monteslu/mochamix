import { areKeysCompatible, parseAnyKey } from '@dj/analysis';
import type { LibTrack } from '../shared/ipc.js';
import type { DeckAudio } from './deck-audio.js';

export type Energy = 'ease' | 'steady' | 'build';
export type Candidate = Pick<
  LibTrack,
  'id' | 'artist' | 'title' | 'filename' | 'genre' | 'bpm' | 'key' | 'rating' | 'stemPath'
>;
export interface PickResult {
  track: Candidate;
  why: string[];
}

// Use a small tempo step as an energy proxy. Radar contributes listening history,
// rating and harmonic fit on desktop. Web libraries can rank without SQLite.
export function pickTrack(
  tracks: readonly Candidate[],
  seedId: number | null,
  heard: ReadonlySet<number>,
  energy: Energy,
  favoriteId: number | null,
  radar: ReadonlyMap<number, number>,
): PickResult | null {
  const seed = tracks.find((t) => t.id === seedId);
  const favorite = tracks.find((t) => t.id === favoriteId);
  const target = (seed?.bpm || 0) * { ease: 0.96, steady: 1, build: 1.04 }[energy];
  const seedKey = parseAnyKey(seed?.key ?? '');
  const favoriteKey = parseAnyKey(favorite?.key ?? '');
  let best: PickResult | null = null;
  let high = -Infinity;
  for (const t of tracks) {
    if (t.id === seedId || heard.has(t.id)) continue;
    const why: string[] = [];
    let score = (t.rating || 0) * 0.015 + (t.stemPath ? 0.03 : 0);
    if (t.bpm > 0) {
      why.push(Math.round(t.bpm) + ' BPM');
      score += target ? 0.5 * Math.max(0, 1 - Math.abs(t.bpm / target - 1) / 0.12) : 0.15;
    }
    const key = parseAnyKey(t.key ?? '');
    if (areKeysCompatible(seedKey, key)) {
      score += 0.3;
      why.push('compatible key ' + t.key);
    }
    if (seed && t.genre && seed.genre?.toLowerCase() === t.genre.toLowerCase()) {
      score += 0.08;
      why.push(t.genre);
    }
    if (seed?.artist && t.artist === seed.artist) score -= 0.08;
    if (
      favorite &&
      ((favorite.genre && t.genre?.toLowerCase() === favorite.genre.toLowerCase()) ||
        (favorite.artist && t.artist === favorite.artist) ||
        areKeysCompatible(favoriteKey, key))
    ) {
      score += 0.27;
      why.push('crowd favorite match');
    }
    score += 0.25 * (radar.get(t.id) ?? 0);
    if (score > high) {
      high = score;
      best = { track: t, why: why.length ? why : ['unplayed this session'] };
    }
  }
  return best;
}

// BPM of the bar at the playhead. Ignore bad annotations and do not extrapolate
// beyond the mapped region. Downbeat frames use the decoded track's sample rate.
export function localBar(bars: Int32Array | null, frame: number, sr: number, bpm: number) {
  if (!bars || bars.length < 2 || frame < bars[0]! || frame >= bars[bars.length - 1]!) return null;
  let lo = 0,
    hi = bars.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]! <= frame) lo = mid;
    else hi = mid;
  }
  const length = bars[hi]! - bars[lo]!;
  const local = (240 * sr) / length;
  if (
    !Number.isFinite(local) ||
    local < 40 ||
    local > 250 ||
    (bpm > 0 && Math.abs(local / bpm - 1) > 0.15)
  )
    return null;
  return { bpm: local, remaining: (bars[hi]! - frame) / sr };
}

// Inspect corresponding quarter-second windows instead of treating a vocal stem
// as continuously occupied. Use both an absolute floor and a mix-relative gate.
function vocalActive(audio: DeckAudio, seconds: number): boolean {
  const vocal = audio.stems?.[3];
  if (!vocal?.length) return false;
  const start = Math.max(0, Math.floor(seconds * audio.sampleRate));
  const end = Math.min(audio.frames, start + Math.round(audio.sampleRate * 0.25));
  let voice = 0,
    total = 0,
    n = 0;
  for (let i = start; i < end; i += 31) {
    for (let c = 0; c < vocal.length; c++) {
      voice += (vocal[c]?.[i] ?? 0) ** 2;
      total += (audio.mix[c]?.[i] ?? 0) ** 2;
      n++;
    }
  }
  return voice > n * 0.008 ** 2 && voice > total * 0.025;
}
export function vocalOverlap(
  a: DeckAudio | null,
  b: DeckAudio | null,
  startA: number,
  startB: number,
  duration: number,
  rateA = 1,
  rateB = 1,
): boolean {
  if (!a?.stems || !b?.stems) return false;
  for (let i = 0; i < duration; i += 0.25) {
    if (vocalActive(a, startA + i * rateA) && vocalActive(b, startB + i * rateB)) return true;
  }
  return false;
}

export function handoff(x: number) {
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  return {
    bassOut: clamp((0.55 - x) / 0.1),
    bassIn: clamp((x - 0.45) / 0.1),
    voiceOut: clamp((0.5 - x) / 0.16),
    voiceIn: clamp((x - 0.5) / 0.16),
  };
}
