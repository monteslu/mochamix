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
  const { bus, engine } = useDj();
  const [lyrics, setLyrics] = useState<Lyrics | null>(null);
  const [pos, setPos] = useState<{ line: number; word: number; ended: boolean }>({ line: -1, word: -1, ended: false });
  const last = useRef('');

  useEffect(() => {
    setLyrics(null);
    if (libraryId == null) return;
    let live = true;
    const load = () =>
      void window.dj.libraryLyrics(libraryId).then((l) => {
        if (live) setLyrics(l && l.lines.length ? l : null);
      });
    load();
    // lyrics set elsewhere (MCP, an import) announce themselves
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
        const ended = li >= 0 && sec >= (lyrics.lines[li]!.e ?? Infinity);
        const key = `${li}:${wi}:${ended}`;
        if (key !== last.current) {
          last.current = key;
          setPos({ line: li, word: wi, ended });
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [lyrics, deckIndex, bus, engine]);

  if (!lyrics) return null;
  const cur = !pos.ended && pos.line >= 0 ? lyrics.lines[pos.line] : undefined;
  const next = lyrics.lines.slice(pos.line + 1).find((l) => l.text);
  return (
    <div className="lyric-strip" title={`Lyrics (${lyrics.source === 'kara' ? 'karaoke' : lyrics.source === 'lrc' ? '.lrc file' : 'from tags'})`}>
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
