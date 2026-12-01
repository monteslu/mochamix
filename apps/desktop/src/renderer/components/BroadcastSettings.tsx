/**
 * BroadcastSettings: the "Broadcast" preferences tab (Mixxx Live Broadcasting). Icecast
 * server, mount, source password and stream info; Go live / Stop drive [Shoutcast],enabled
 * (so a mapped controller button works too). Streams WebM/Opus (Icecast 2.4+).
 */

import { useEffect, useState } from 'react';
import { BROADCAST, BroadcastKeys } from '@dj/control-bus';
import { useDj, useControlValue } from '../dj-context.js';
import type { BroadcastSettings as Cfg } from '../../shared/ipc.js';

const EMPTY: Cfg = { host: '', port: 8000, mount: '/live', user: 'source', password: '', name: 'MochaMix live', genre: '', description: '', public: false, bitrateKbps: 160 };
const STATUS = ['off', 'connecting…', 'LIVE', 'failed'];

export function BroadcastSettings(): React.JSX.Element {
  const { bus, broadcast } = useDj();
  const [cfg, setCfg] = useState<Cfg>(EMPTY);
  const enabled = useControlValue(BROADCAST, BroadcastKeys.enabled);
  const status = useControlValue(BROADCAST, BroadcastKeys.status);
  useEffect(() => {
    void window.dj.settingsGet('broadcast').then((v) => v && setCfg({ ...EMPTY, ...(JSON.parse(v) as Cfg) }));
  }, []);
  const update = (patch: Partial<Cfg>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    void window.dj.settingsSet('broadcast', JSON.stringify(next));
  };
  const field = (label: string, k: keyof Cfg, type = 'text') => (
    <label className="prefs-row slider-row" key={k}>
      <span>{label}</span>
      <input
        className="track-info-input"
        style={{ maxWidth: 260 }}
        type={type}
        value={String(cfg[k] ?? '')}
        onChange={(e) => update({ [k]: type === 'number' ? Number(e.target.value) : e.target.value } as Partial<Cfg>)}
      />
    </label>
  );
  return (
    <div className="prefs-panel">
      <p className="prefs-note" style={{ marginTop: 0, borderTop: 'none', paddingTop: 0 }}>
        Stream the master mix live to an Icecast server (2.4 or newer), as WebM/Opus. Recording and broadcasting can run at the same time.
      </p>
      {field('Server host', 'host')}
      {field('Port', 'port', 'number')}
      {field('Mount', 'mount')}
      {field('Source user', 'user')}
      {field('Source password', 'password', 'password')}
      {field('Stream name', 'name')}
      {field('Genre', 'genre')}
      {field('Description', 'description')}
      {field('Bitrate (kbps)', 'bitrateKbps', 'number')}
      <label className="prefs-row">
        <input type="checkbox" checked={!!cfg.tls} onChange={(e) => update({ tls: e.target.checked })} />
        <span>Use HTTPS (TLS)</span>
      </label>
      <label className="prefs-row">
        <input type="checkbox" checked={!!cfg.public} onChange={(e) => update({ public: e.target.checked })} />
        <span>List in the public stream directory</span>
      </label>
      <div className="prefs-dir-actions">
        <button className={enabled > 0.5 ? 'active' : ''} onClick={() => bus.set(BROADCAST, BroadcastKeys.enabled, enabled > 0.5 ? 0 : 1)}>
          {enabled > 0.5 ? '■ Stop broadcast' : '● Go live'}
        </button>
        <span className="bus-hint" data-status={STATUS[Math.round(status)]}>
          {STATUS[Math.round(status)]}
          {broadcast.detail ? ` (${broadcast.detail})` : ''}
        </span>
      </div>
    </div>
  );
}
