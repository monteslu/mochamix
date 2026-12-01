/**
 * Getting audio into sampler slots: a library track / file, or a GRAB: the next N bars of
 * one stem (or the full mix) of a loaded deck, starting at the beat nearest the playhead.
 * Grabbing the vocal of the playing track into a pad is a live-remix move.
 */

import { decodeArrayBuffer } from '@dj/codec';
import { deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';
import type { Engine } from '@dj/audio-engine';
import { STEM_COLORS } from '@dj/waveform';
import { getDeckAudio, sliceChannels } from './deck-audio.js';

export async function loadFileToSampler(
  engine: Engine,
  index: number,
  file: { name: string; data: ArrayBuffer },
  meta: { bpm?: number; title?: string } = {},
): Promise<void> {
  const ctx = engine.audioContext;
  if (!ctx || !engine.samplers) throw new Error('audio not started');
  const d = await decodeArrayBuffer(ctx, file.data, file.name);
  const all = new Float32Array(d.sampleBuffer);
  const ch: Float32Array[] = [];
  for (let c = 0; c < d.channels; c++) ch.push(all.slice(c * d.frames, (c + 1) * d.frames));
  engine.samplers.load(index, ch, d.sampleRate, { bpm: meta.bpm, name: meta.title ?? file.name.replace(/\.[^.]+$/, '') });
}

/** Frame range of `bars` bars starting at the beat nearest `pos` (pure). */
export function grabRange(pos: number, firstBeat: number, bpm: number, sampleRate: number, bars: number): { start: number; length: number } {
  const beat = (60 / bpm) * sampleRate;
  const k = Math.round((pos - firstBeat) / beat);
  const start = Math.max(0, firstBeat + k * beat);
  return { start, length: bars * 4 * beat };
}

/** stem: 0..3 (drums/bass/other/vocals) or 'mix'. */
export function grabToSampler(
  engine: Engine,
  bus: ControlBus,
  deckIndex: number,
  stem: number | 'mix',
  bars: number,
  samplerIndex: number,
): string {
  const a = getDeckAudio(deckIndex);
  if (!a || !engine.samplers) throw new Error('no track on that deck');
  const g = deckGroup(deckIndex + 1);
  const bpm = bus.get(g, DeckKeys.fileBpm);
  if (!(bpm > 0)) throw new Error('the deck has no BPM yet');
  const src = stem === 'mix' ? a.mix : a.stems?.[stem];
  if (!src) throw new Error('this track has no stems (generate them first)');
  const pos = bus.get(g, DeckKeys.playPosition) * a.frames;
  const { start, length } = grabRange(pos, Math.max(0, bus.get(g, DeckKeys.firstBeatFrame)), bpm, a.sampleRate, bars);
  const what = stem === 'mix' ? 'mix' : (STEM_COLORS[stem]?.name ?? `stem ${stem}`);
  const name = `${what} · ${a.title}`;
  engine.samplers.load(samplerIndex, sliceChannels(src, start, length), a.sampleRate, { bpm, name });
  return name;
}
