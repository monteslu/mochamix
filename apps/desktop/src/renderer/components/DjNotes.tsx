import { useEffect, useState } from 'react';
import { audience } from '../agent-performance.js';

import { deck, DeckKeys } from '@dj/control-bus';
import { useDj } from '../dj-context.js';
import { getDeckTrack, useDeckTrack } from '../deck-state.js';
import { NUM_DECKS } from '../deck-count.js';
function Option({ d }: { d: number }) {
  const t = useDeckTrack(d - 1);
  return (
    <option value={d} disabled={!t.libraryId}>
      {d} · {t.title || 'Empty'}
    </option>
  );
}
function Ratings() {
  const { bus } = useDj(),
    [to, T] = useState(1),
    [from, F] = useState(0),
    [message, M] = useState('');
  const options = Array.from({ length: NUM_DECKS }, (_, i) => <Option key={i} d={i + 1} />);
  async function rate(rating: 1 | -1) {
    try {
      const trackId = getDeckTrack(to - 1).libraryId,
        fromId = from ? getDeckTrack(from - 1).libraryId : undefined;
      if (!trackId || (from && !fromId)) throw Error('Choose loaded library tracks');
      await window.dj.gig!({
        op: 'rate',
        trackId,
        fromId: fromId ?? undefined,
        rating,
        bpm: bus.get(deck(to), DeckKeys.bpm),
      });
      M('Saved ' + (rating === 1 ? '+1' : '−1') + ' · ' + (from ? from + ' → ' : '') + to);
    } catch (e) {
      M(String(e));
    }
  }
  return (
    <>
      <p>Save crowd response locally for Cheerion</p>
      <div>
        <select
          aria-label="Transition from"
          value={from}
          onChange={(e) => F(+e.target.value)}
          style={{ maxWidth: 145 }}
        >
          <option value={0}>Song only</option>
          {options}
        </select>
        →
        <select
          aria-label="Rate deck"
          value={to}
          onChange={(e) => T(+e.target.value)}
          style={{ maxWidth: 145 }}
        >
          {options}
        </select>
        <button type="button" disabled={from === to} onClick={() => rate(1)}>
          Worked
        </button>
        <button type="button" disabled={from === to} onClick={() => rate(-1)}>
          Fell flat
        </button>
        <span role="status">{message}</span>
      </div>
    </>
  );
}
const read = () => audience({ op: 'read' });
export function DjNotes(): React.JSX.Element | null {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [session, setSession] = useState(read);
  const [text, setText] = useState('');
  useEffect(() => {
    const refresh = () => setSession(read());
    const sync = () => {
      void window.dj.mcpSettings?.().then((s) => setEnabled(s.enabled));
    };
    sync();
    window.addEventListener('audience-change', refresh);
    window.addEventListener('mcp-change', sync);
    return () => {
      window.removeEventListener('audience-change', refresh);
      window.removeEventListener('mcp-change', sync);
    };
  }, []);
  if (!enabled && !window.dj.gig) return null;
  function send(op: 'brief' | 'feedback') {
    if (!text.trim()) return;
    audience({ op, text: text.trim() });
    setText('');
  }
  return (
    <div className="dj-notes">
      <button
        className="tiny active"
        title="Crowd response and DJ notes"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        🤖 DJ notes
      </button>
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send('feedback');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false);
          }}
        >
          {window.dj.gig && <Ratings />}
          {enabled && (
            <>
              <strong>Notes for the DJ</strong>
              <p>
                Available when your agent reads the audience tool. Notes clear when you close
                MochaMix.
              </p>
              {session.brief && (
                <p>
                  <b>Crowd</b> · {session.brief}
                </p>
              )}
              {session.feedback.slice(-3).map((n, i) => (
                <p key={i}>{n.text}</p>
              ))}
              <input
                autoFocus
                maxLength={1000}
                placeholder="They love disco, keep it going"
                aria-label="DJ note"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <div>
                <button className="tiny" disabled={!text.trim()}>
                  Add feedback
                </button>
                <button
                  type="button"
                  className="tiny"
                  disabled={!text.trim()}
                  onClick={() => send('brief')}
                >
                  Set crowd brief
                </button>
                <button type="button" className="tiny" onClick={() => audience({ op: 'clear' })}>
                  Clear
                </button>
                <button type="button" className="tiny" onClick={() => setOpen(false)}>
                  Close
                </button>
              </div>
            </>
          )}
        </form>
      )}
    </div>
  );
}
