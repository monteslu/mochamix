import { useEffect, useState } from 'react';
import { audience } from '../agent-performance.js';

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
  if (!enabled) return null;
  function send(op: 'brief' | 'feedback') {
    if (!text.trim()) return;
    audience({ op, text: text.trim() });
    setText('');
  }
  return (
    <div className="dj-notes">
      <button
        className="tiny active"
        title="MCP enabled · crowd brief and feedback"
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
          <strong>Notes for the DJ</strong>
          <p>
            Available when your agent reads the audience tool. Notes clear when you close MochaMix.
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
        </form>
      )}
    </div>
  );
}
