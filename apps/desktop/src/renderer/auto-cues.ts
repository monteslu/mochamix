/**
 * Auto cue points from phrase analysis. The track is cut into 8-bar phrases on its real
 * downbeats (or the constant grid); each phrase gets an energy (RMS of the drums stem when
 * the track has stems, else the mix) and, on stem tracks, a vocal level. Then:
 *   Intro     first phrase
 *   Vocal in  first phrase whose vocal level passes 25% of the loudest (stem tracks)
 *   Drop      the biggest energy RISE into a phrase (after the intro)
 *   Break     the biggest energy FALL after the drop
 *   Outro     the last phrase where energy steps down near the end
 * Pure; the caller writes the cues into empty hotcue slots.
 */

import {
  deck as deckGroup,
  DeckKeys,
  hotcuePositionKey,
  hotcueEnabledKey,
  hotcueColorKey,
  hotcueTypeKey,
  hotcueEndPositionKey,
  HOTCUE_TYPE_CUE,
  type ControlBus,
} from '@dj/control-bus';
import { getDeckAudio } from './deck-audio.js';
import { getDeckTrack } from './deck-state.js';
import { cuePersistence } from './cue-persistence.js';


export interface AutoCue {
  label: 'Intro' | 'Vocal in' | 'Drop' | 'Break' | 'Outro';
  frame: number;
  color: number;
}

export const AUTO_CUE_COLORS: Record<AutoCue['label'], number> = {
  Intro: 0x42d4f4,
  'Vocal in': 0xf472b6,
  Drop: 0xff5a5a,
  Break: 0xa78bfa,
  Outro: 0x37b6ff,
};

/** Bar starts: the analyzed downbeats, else a constant grid. */
export function barStarts(frames: number, downbeats: ArrayLike<number> | null, bpm: number, firstBeat: number, sampleRate: number): number[] {
  if (downbeats && downbeats.length > 4) return Array.from(downbeats);
  if (!(bpm > 0)) return [];
  const bar = (60 / bpm) * 4 * sampleRate;
  const out: number[] = [];
  for (let f = Math.max(0, firstBeat); f < frames; f += bar) out.push(f);
  return out;
}

/** RMS of [a, b) over the given channels, strided for speed. */
export function rmsRange(chans: readonly Float32Array[], a: number, b: number): number {
  let sum = 0;
  let n = 0;
  const step = Math.max(1, Math.floor((b - a) / 4000));
  for (const c of chans) {
    for (let i = Math.max(0, Math.floor(a)); i < Math.min(c.length, b); i += step) {
      sum += c[i]! * c[i]!;
      n++;
    }
  }
  return n ? Math.sqrt(sum / n) : 0;
}

export function autoCues(opts: {
  frames: number;
  bars: number[];
  /** Per-phrase energy source (drums stem or mix). */
  energy: readonly Float32Array[];
  /** Vocal stem channels, when the track has stems. */
  vocals?: readonly Float32Array[] | null;
  barsPerPhrase?: number;
}): AutoCue[] {
  const per = opts.barsPerPhrase ?? 8;
  const starts: number[] = [];
  for (let i = 0; i < opts.bars.length; i += per) starts.push(opts.bars[i]!);
  if (starts.length < 3) return [];
  const ends = starts.map((s, i) => starts[i + 1] ?? opts.frames);
  const e = starts.map((s, i) => rmsRange(opts.energy, s, ends[i]!));
  const out: AutoCue[] = [{ label: 'Intro', frame: starts[0]!, color: AUTO_CUE_COLORS.Intro }];

  if (opts.vocals && opts.vocals.length) {
    const v = starts.map((s, i) => rmsRange(opts.vocals!, s, ends[i]!));
    const vmax = Math.max(...v);
    const first = v.findIndex((x) => vmax > 0 && x > 0.25 * vmax);
    if (first > 0) out.push({ label: 'Vocal in', frame: starts[first]!, color: AUTO_CUE_COLORS['Vocal in'] });
  }

  let drop = -1;
  let best = 0;
  for (let i = 1; i < e.length; i++) {
    const rise = e[i]! - e[i - 1]!;
    if (rise > best) {
      best = rise;
      drop = i;
    }
  }
  const peak = Math.max(...e);
  if (drop > 0 && best > 0.15 * peak) out.push({ label: 'Drop', frame: starts[drop]!, color: AUTO_CUE_COLORS.Drop });

  if (drop > 0) {
    let brk = -1;
    let fall = 0;
    for (let i = drop + 1; i < e.length - 1; i++) {
      const f = e[i - 1]! - e[i]!;
      if (f > fall) {
        fall = f;
        brk = i;
      }
    }
    if (brk > 0 && fall > 0.15 * peak) out.push({ label: 'Break', frame: starts[brk]!, color: AUTO_CUE_COLORS.Break });
  }

  for (let i = e.length - 1; i >= Math.floor(e.length * 0.6); i--) {
    if (e[i]! < 0.75 * e[i - 1]!) {
      out.push({ label: 'Outro', frame: starts[i]!, color: AUTO_CUE_COLORS.Outro });
      break;
    }
  }
  return out;
}

/** Analyze deck `d` and write the cues into its EMPTY hotcue slots 1-8. Returns what it set. */
export function applyAutoCues(bus: ControlBus, d: number,offset=0,labels=""): AutoCue[] {
  const a = getDeckAudio(d);
  if (!a) throw new Error('load a track first');
  const g = deckGroup(d + 1);
  const bars = barStarts(
    a.frames,
    getDeckTrack(d).downbeatFrames,
    bus.get(g, DeckKeys.fileBpm),
    Math.max(0, bus.get(g, DeckKeys.firstBeatFrame)),
    a.sampleRate,
  );
  if (!bars.length) throw new Error('the track has no beat grid yet');
  const cues = autoCues({ frames: a.frames, bars, energy: a.stems?.[0] ?? a.mix, vocals: a.stems?.[3] ?? null });
  const placed: AutoCue[] = [];
  let slot = 1;
  for (const item of cues) {
    if(labels&&!labels.toLowerCase().split(",").map(s=>s.trim()).includes(item.label.toLowerCase()))continue;
    const c={...item,frame:Math.max(0,Math.min(a.frames-1,Math.round(item.frame+offset*240*a.sampleRate/(bus.get(g,DeckKeys.fileBpm)||120))))};
    while (slot <= 8 && bus.get(g, hotcueEnabledKey(slot)) > 0.5) slot++;
    if (slot > 8) break;
    bus.set(g, hotcuePositionKey(slot), c.frame);
    bus.set(g, hotcueTypeKey(slot), HOTCUE_TYPE_CUE);
    bus.set(g, hotcueEndPositionKey(slot), -1);
    bus.set(g, hotcueColorKey(slot), c.color);
    bus.set(g, hotcueEnabledKey(slot), 1);
    cuePersistence()?.setLabel(d, slot - 1, c.label);
    placed.push(c);
    slot++;
  }
  return placed;
}
