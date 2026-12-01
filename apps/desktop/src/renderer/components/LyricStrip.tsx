import { useEffect, useRef, useState } from 'react';
import { deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { useDj } from '../dj-context.js';
import { lineAt, type Lyrics } from '../../shared/lyrics.js';

/**
 * The current lyric line of a deck (and the next one, dimmed), with the sung word lit when
 * word times exist. Renders nothing for tracks without synced lyrics. Re-renders only when
 * the line or word changes: the clock is read in one rAF loop, no per-frame React work.
 */
export function LyricStrip({ deckIndex, libraryId }: { deckIndex: number; libraryId: number | null }): React.JSX.Element | null {
  const { bus, engine, lyrics: transcriber } = useDj();
  const [looked, setLooked] = useState(false);
  const [, bump] = useState(0);
  useEffect(() => transcriber.onChange(() => bump((n) => n + 1)), [transcriber]);
  const [lyrics, setLyrics] = useState<Lyrics | null>(null);
  const [pos, setPos] = useState<{ line: number; word: number }>({ line: -1, word: -1 });
  const last = useRef('');

  useEffect(() => {
    setLyrics(null);
    setLooked(false);
    if (libraryId == null) return;
    let live = true;
    const load = () =>
      void window.dj.libraryLyrics(libraryId).then((l) => {
        if (!live) return;
        setLyrics(l && l.lines.length ? l : null);
        setLooked(true);
      });
    load();
    // a transcription finishing elsewhere (track menu) announces itself
    const onNew = (e: Event) => (e as CustomEvent<number>).detail === libraryId && load();
    window.addEventListener('lyrics-updated', onNew);
    return () => {
      live = false;
      window.removeEventListener('lyrics-updated', onNew);
    };
  }, [libraryId]);

  useEffect(() => {
    if (!lyrics) return;
    const g = deckGroup(deckIndex + 1);
    let raf = 0;
    const tick = () => {
      const sr = bus.get(g, DeckKeys.trackSampleRate);
      if (sr > 0) {
        const sec = engine.audibleFrame(deckIndex) / sr;
        const li = lineAt(lyrics.lines, sec);
        const words = li >= 0 ? lyrics.lines[li]!.words : undefined;
        let wi = -1;
        if (words) for (let i = 0; i < words.length && words[i]!.t <= sec; i++) wi = i;
        const key = `${li}:${wi}`;
        if (key !== last.current) {
          last.current = key;
          setPos({ line: li, word: wi });
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [lyrics, deckIndex, bus, engine]);

  const busy = transcriber.busy.get(deckIndex);
  if (busy) return <div className="lyric-strip lyric-busy">{busy}</div>;
  if (!lyrics) {
    if (!looked || libraryId == null) return null;
    return (
      <div className="lyric-strip lyric-none">
        <button
          className="tiny"
          onClick={() => void transcriber.transcribe(deckIndex).catch((e) => console.warn('[lyrics]', e))}
          title="Transcribe this track's lyrics with Whisper (runs on this computer; uses the vocal stem when the track has stems). The first run downloads the model."
        >
          ♪ transcribe lyrics
        </button>
      </div>
    );
  }
  const cur = pos.line >= 0 ? lyrics.lines[pos.line] : undefined;
  const next = lyrics.lines.slice(pos.line + 1).find((l) => l.text);
  return (
    <div className="lyric-strip" title={`Lyrics (${lyrics.source === 'whisper' ? 'transcribed' : lyrics.source === 'lrc' ? '.lrc file' : 'from tags'})`}>
      <div className="lyric-now">
        {cur?.words
          ? cur.words.map((w, i) => (
              <span key={i} className={i <= pos.word ? 'sung' : ''}>
                {w.text}{' '}
              </span>
            ))
          : (cur?.text ?? '')}
      </div>
      <div className="lyric-next">{next?.text ?? ''}</div>
    </div>
  );
}
