/**
 * TrackInfoModal: details + tag editor for a library track (Mixxx's track Properties
 * dialog). Opened from the row right-click menu. Editable fields save to the library DB
 * (onSave); read-only facts (duration, bitrate, path, stems) are shown below them.
 * Esc or backdrop click closes without saving.
 */

import { PreparationPanel } from './PreparationPanel.js';
import { useEffect, useState } from 'react';
import type { LibTrack, TrackMetadataPatch } from '../../shared/ipc.js';
import { parseAnyKey, keyToCamelot } from '@dj/analysis';

function fmtDuration(s: number | null): string {
  if (!s || s <= 0) return '-';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

type EditableKey = 'title' | 'artist' | 'album' | 'genre' | 'year' | 'key' | 'comment';
const EDITABLE: Array<[EditableKey, string]> = [
  ['title', 'Title'],
  ['artist', 'Artist'],
  ['album', 'Album'],
  ['genre', 'Genre'],
  ['year', 'Year'],
  ['key', 'Key'],
  ['comment', 'Comment'],
];

export function TrackInfoModal({
  track,
  onClose,
  onSave,
}: {
  track: LibTrack;
  onClose: () => void;
  /** When provided, the text fields are editable and Save writes the changed ones. */
  onSave?: (patch: TrackMetadataPatch) => void;
}): React.JSX.Element {
  const initial = (k: EditableKey): string => (k === 'title' ? (track.title ?? '') : ((track[k] as string | null | undefined) ?? ''));
  const [vals, setVals] = useState<Record<EditableKey, string>>(() =>
    Object.fromEntries(EDITABLE.map(([k]) => [k, initial(k)])) as Record<EditableKey, string>,
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = () => {
    const patch: TrackMetadataPatch = {};
    for (const [k] of EDITABLE) {
      const v = vals[k].trim();
      if (v === initial(k).trim()) continue;
      if (k === 'key' && v) {
        // Accept any notation (Am, 1m, 8A, C#m); the library stores Camelot.
        const kn = parseAnyKey(v);
        patch.key = kn ? keyToCamelot(kn) : v;
      } else {
        patch[k] = v || null;
      }
    }
    if (Object.keys(patch).length) onSave?.(patch);
    onClose();
  };

  const facts: Array<[string, string]> = [
    ['BPM', track.bpm > 0 ? track.bpm.toFixed(2).replace(/\.00$/, '') : '-'],
    ['Duration', fmtDuration(track.duration)],
    ['Bitrate', track.bitrate ? `${Math.round(track.bitrate / 1000)} kbps` : '-'],
    ['Format', track.filetype ? track.filetype.toUpperCase() : '-'],
    ['Rating', track.rating ? '★'.repeat(track.rating) : '-'],
    ['Stems', track.stemPath ? 'Generated ✓' : 'Not generated'],
    ['Plays', String(track.timesPlayed ?? 0)],
    ['Last played', track.lastPlayed ?? '-'],
    // Once a track is converted to stems, the .stem.mp4 is the file we play + reference.
    ['Path', track.stemPath || track.location],
  ];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="track-info-modal" onClick={(e) => e.stopPropagation()}>
        <header className="track-info-header">
          <h2>Track Info</h2>
          <button className="tiny" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <dl className="track-info-grid">
          {EDITABLE.map(([k, label]) => (
            <div className="track-info-row" key={k}>
              <dt>{label}</dt>
              <dd>
                {onSave ? (
                  <input
                    className="track-info-input"
                    value={vals[k]}
                    placeholder={k === 'title' ? track.filename : '-'}
                    onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') save();
                    }}
                  />
                ) : (
                  vals[k] || (k === 'title' ? track.filename : '-')
                )}
              </dd>
            </div>
          ))}
          {facts.map(([label, value]) => (
            <div className="track-info-row" key={label}>
              <dt>{label}</dt>
              <dd className={label === 'Path' ? 'track-info-path' : undefined}>{value}</dd>
            </div>
          ))}
        </dl>
        {window.dj?.prepareTrack && <PreparationPanel key={track.id} id={track.id} />}
        {onSave && (
          <footer className="track-info-footer">
            <button onClick={onClose}>Cancel</button>
            <button className="primary" onClick={save}>
              Save
            </button>
          </footer>
        )}
      </div>
    </div>
  );
}
