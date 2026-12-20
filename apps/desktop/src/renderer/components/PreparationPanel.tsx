import { useState } from 'react';
import type { Preview, Request, Source } from '../../shared/preparation.js';
import { useDj } from '../dj-context.js';
import { prepareTrack } from '../prepare-track.js';

export function PreparationPanel({ id }: { id: number }) {
  const { engine } = useDj();
  const [preview, setPreview] = useState<Preview>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(op: Request['op'], source?: Source) {
    setBusy(true);
    try {
      const result = await prepareTrack(engine, id, { op, token: preview?.token, source });
      setPreview(result);
      setMessage(op === 'preview' ? '' : op === 'undo' ? 'Import undone' : 'Saved to library');
    } catch (err) {
      setMessage(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="prep-panel">
      <div>
        <button disabled={busy} onClick={() => void run('preview')}>
          {busy ? 'Reading…' : preview ? 'Refresh preview' : 'Preview grid, cues and lyrics'}
        </button>
        <span role="status">{message}</span>
      </div>
      {preview && (
        <>
          <strong>{preview.file}</strong>
          <div>
            Library {preview.currentBpm || '—'} BPM {preview.locked && '(locked, kept)'}
            {preview.grid
              ? ' · Embedded ' +
                preview.grid.bpm +
                ' BPM · First downbeat ' +
                preview.grid.firstDownbeat.toFixed(3) +
                ' s'
              : ' · No supported grid'}
          </div>
          {preview.add.map((c) => (
            <div key={c.slot}>
              Pad {c.slot} · {c.name} · {c.sec.toFixed(3)} s
            </div>
          ))}
          {preview.warnings.map((w, i) => (
            <div key={i}>{w}</div>
          ))}
          <div>
            {(preview.changeGrid || preview.add.length > 0) && (
              <button disabled={busy} onClick={() => void run('apply')}>
                {preview.changeGrid ? 'Import and lock grid' : 'Keep grid'} · Add{' '}
                {preview.add.length} cues
              </button>
            )}
            {preview.canUndo && (
              <button disabled={busy} onClick={() => void run('undo')}>
                Undo import
              </button>
            )}
          </div>
          <label>
            Lyrics{' '}
            <select
              value={preview.selected}
              disabled={busy}
              onChange={(e) => void run('lyrics', e.target.value as Source)}
            >
              {[...new Set([...preview.sources, preview.selected])].map((s) => (
                <option key={s} value={s}>
                  {s === 'kara' ? 'Karaoke' : s}
                </option>
              ))}
            </select>{' '}
            {preview.effective ?? 'No timed lyrics'}
          </label>
          <small>Changes save immediately to the library. Audio files stay untouched.</small>
        </>
      )}
    </section>
  );
}
