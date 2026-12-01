/**
 * "Transcribe lyrics" for a loaded deck: Whisper over the deck's VOCAL stem (or the full
 * mix when the track has no stems: works, but a backing track makes it worse), in a worker,
 * then stored with the track (source 'whisper') and shown on the deck.
 */

import { transcribeLyricsInWorker, type TranscribeOpts } from '@dj/stems';
import { getDeckAudio } from './deck-audio.js';
import { getDeckTrack } from './deck-state.js';
import type { Lyrics } from '../shared/lyrics.js';

export class LyricsTranscriber {
  /** deck -> status line while transcribing */
  readonly busy = new Map<number, string>();
  private listeners = new Set<() => void>();

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private set(d: number, s: string | null): void {
    if (s == null) this.busy.delete(d);
    else this.busy.set(d, s);
    for (const l of this.listeners) l();
  }

  async transcribe(d: number, opts: Omit<TranscribeOpts, 'onLog'> = {}): Promise<Lyrics> {
    const a = getDeckAudio(d);
    const id = getDeckTrack(d).libraryId;
    if (!a || id == null) throw new Error('load a library track first');
    if (this.busy.has(d)) throw new Error('already transcribing this deck');
    const vocals = a.stems?.[3];
    const src = vocals ?? a.mix;
    this.set(d, vocals ? 'transcribing the vocal stem…' : 'transcribing (no stems: using the full mix)…');
    try {
      const lines = await transcribeLyricsInWorker(src[0]!, src[1] ?? src[0]!, a.sampleRate, {
        ...opts,
        onLog: (m) => this.set(d, m.length > 80 ? `${m.slice(0, 77)}…` : m),
      });
      const l: Lyrics = { source: 'whisper', lines };
      await window.dj.librarySetLyrics(id, l);
      window.dispatchEvent(new CustomEvent('lyrics-updated', { detail: id }));
      return l;
    } finally {
      this.set(d, null);
    }
  }
}
