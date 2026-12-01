import { useEffect, useState } from 'react';
import { useDj } from '../dj-context.js';

/**
 * Ableton Link toggle (titlebar). Off: "LINK". On: session tempo + peer count and a beat
 * light that blinks on the session's bar phase, so you can see you're locked.
 */
export function LinkButton(): React.JSX.Element {
  const { link } = useDj();
  const [, bump] = useState(0);
  const [phase, setPhase] = useState(0);
  useEffect(() => link.onChange(() => bump((n) => n + 1)), [link]);
  useEffect(() => {
    if (!link.enabled) return;
    let raf = 0;
    const loop = () => {
      setPhase(Math.floor((((link.beat() % 4) + 4) % 4)));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [link, link.enabled]);
  const s = link.state;
  const on = !!s?.enabled;
  return (
    <button
      className={`tiny link-btn ${on ? 'active' : ''}`}
      onClick={() => void link.enable(!on).catch((e) => console.warn('[link]', e))}
      title={
        on
          ? `Ableton Link: ${s!.peers} peer${s!.peers === 1 ? '' : 's'}. SYNC'd decks follow the session; make a deck the sync leader to set the session tempo.`
          : 'Ableton Link: sync tempo and phase with Live, Bitwig, Traktor and apps on this network'
      }
    >
      LINK
      {on && (
        <>
          <span className="link-bpm">{s!.bpm.toFixed(1)}</span>
          <span className="link-peers">{s!.peers}</span>
          <span className="link-beats" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (
              <i key={i} className={i === phase ? 'lit' : ''} />
            ))}
          </span>
        </>
      )}
    </button>
  );
}
