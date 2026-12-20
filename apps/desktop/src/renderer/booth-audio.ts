import { deck, DeckKeys as D } from '@dj/control-bus';
import type { DjRuntime } from './dj-context.js';
import { getDeckAudio, type DeckAudio } from './deck-audio.js';
import { getDeckTrack } from './deck-state.js';
import { loadTrackToDeck } from './track-loader.js';
import { bestPreview } from './preparation.js';

export async function load(rt: DjRuntime, d: number, id: number, clone = false) {
  await rt.start();
  const { bus } = rt,
    g = deck(d + 1),
    other = deck(2 - d);
  const file = await window.dj.readTrackById(id);
  if (!file) throw Error('Track unavailable');
  if (bus.get(g, D.play) || bus.get(g, D.scratching) || bus.get(g, D.loading))
    throw Error('Stop the destination deck first');
  await loadTrackToDeck(rt, d, { file, libraryId: id, coverPath: file.path });
  if (clone && getDeckTrack(1 - d).libraryId === id) {
    for (const k of [
      D.rateRange,
      D.rate,
      D.pitch,
      D.keylock,
      D.loopStartPosition,
      D.loopEndPosition,
      D.loopEnabled,
      D.playPosition,
      D.play,
    ])
      bus.set(g, k, bus.get(other, k));
  }
}
const previews = new Set<AudioBufferSourceNode>();
export function silence() {
  for (const s of previews) s.stop();
  previews.clear();
}
export function audition(
  rt: DjRuntime,
  parts: { audio: DeckAudio; start: number }[],
  duration = 15,
) {
  silence();
  const ctx = rt.engine.audioContext,
    pfl = rt.engine.getBuses()?.pflIn;
  if (!ctx || !pfl) throw Error('Start audio first');
  if (rt.engine.getOutputDevice('headphone') === rt.engine.getOutputDevice('master'))
    throw Error('Choose a dedicated headphone output in Audio settings first');
  const buffers = parts.map(({ audio: a, start }) => {
    const offset = Math.round(start * a.sampleRate),
      n = Math.min(a.frames - offset, Math.round(duration * a.sampleRate));
    if (n <= 0 || offset < 0) throw Error('Preview outside track');
    const buf = ctx.createBuffer(a.mix.length, n, a.sampleRate);
    a.mix.forEach((ch, i) => buf.getChannelData(i).set(ch.subarray(offset, offset + n)));
    return buf;
  });
  const time = ctx.currentTime + 0.03;
  buffers.forEach((buf, i) => {
    const s = ctx.createBufferSource(),
      gain = ctx.createGain();
    s.buffer = buf;
    s.connect(gain).connect(pfl);
    if (parts.length === 2) {
      gain.gain.setValueAtTime(i ? 0 : 1, time);
      gain.gain.linearRampToValueAtTime(i ? 1 : 0, time + duration);
    }
    previews.add(s);
    s.onended = () => {
      previews.delete(s);
      s.disconnect();
      gain.disconnect();
    };
    s.start(time);
  });
}
export async function preview(rt: DjRuntime, id: number) {
  await rt.start();
  const f = await window.dj.readTrackById(id, true);
  if (!f) throw Error('Track unavailable');
  const buf = await rt.engine.audioContext!.decodeAudioData(f.data);
  const audio = {
    mix: [buf.getChannelData(0), buf.getChannelData(buf.numberOfChannels - 1)],
    frames: buf.length,
    sampleRate: buf.sampleRate,
    title: f.name,
    stems: null,
  };
  audition(rt, [{ audio, start: bestPreview(audio) }]);
}
export function excerpt(d: number, stem: number, start: number, end: number) {
  const a = getDeckAudio(d),
    ch = stem < 0 ? a?.mix : a?.stems?.[stem];
  if (!a || !ch || start < 0 || end <= start || start >= a.frames / a.sampleRate)
    throw Error('Select valid audio and range');
  return {
    sampleRate: a.sampleRate,
    channels: ch.map((c) =>
      c.slice(Math.round(start * a.sampleRate), Math.round(end * a.sampleRate)),
    ),
  };
}
export function wave(ch: Float32Array[], sr: number) {
  const n = ch[0]!.length,
    size = n * ch.length * 2,
    b = new ArrayBuffer(44 + size),
    v = new DataView(b);
  function word(i: number, s: string) {
    for (let j = 0; j < s.length; j++) v.setUint8(i + j, s.charCodeAt(j));
  }
  word(0, 'RIFF');
  v.setUint32(4, 36 + size, true);
  word(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, ch.length, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * ch.length * 2, true);
  v.setUint16(32, ch.length * 2, true);
  v.setUint16(34, 16, true);
  word(36, 'data');
  v.setUint32(40, size, true);
  for (let j = 0; j < ch.length; j++)
    for (let i = 0; i < n; i++)
      v.setInt16(44 + (i * ch.length + j) * 2, Math.max(-1, Math.min(1, ch[j]![i]!)) * 32767, true);
  return b;
}
