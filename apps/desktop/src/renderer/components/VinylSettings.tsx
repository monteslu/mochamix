import { useEffect, useState } from 'react';
import { deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { InputManager, type InputDevice } from '@dj/audio-engine';
import { useDj, useControl, useControlValue } from '../dj-context.js';
import { NUM_DECKS } from '../deck-count.js';
import { VINYL_TIMECODES } from '../vinyl-service.js';

const MODES = ['Absolute (follows the needle)', 'Relative (speed only)', 'Constant'];
const STATUS = ['off', 'locked', 'moving, no position', 'no timecode'];

/** Preferences > Vinyl Control: per-deck timecode input, timecode, speed, mode. */
export function VinylSettings(): React.JSX.Element {
  const [devices, setDevices] = useState<InputDevice[]>([]);
  useEffect(() => {
    void InputManager.listInputs().then(setDevices).catch(() => setDevices([]));
  }, []);
  return (
    <div className="prefs-panel">
      <p className="prefs-note" style={{ marginTop: 0, borderTop: 'none', paddingTop: 0 }}>
        Play MochaMix from timecode vinyl or CDs (DVS). Connect each turntable to an input pair on your audio interface (line level), pick
        the timecode, then press VINYL on the deck. Decoding uses xwax, the decoder Mixxx uses.
      </p>
      {Array.from({ length: NUM_DECKS }, (_, d) => (
        <VinylDeckRow key={d} d={d} devices={devices} />
      ))}
    </div>
  );
}

function VinylDeckRow({ d, devices }: { d: number; devices: InputDevice[] }): React.JSX.Element {
  const { vinyl } = useDj();
  const g = deckGroup(d + 1);
  const [cfg, setCfg] = useState(vinyl.config[d]!);
  const [mode, setMode] = useControl(g, DeckKeys.vinylcontrolMode);
  const status = useControlValue(g, DeckKeys.vinylcontrolStatus);
  const rate = useControlValue(g, DeckKeys.vinylcontrolRate);
  const update = (p: Partial<typeof cfg>) => {
    setCfg({ ...cfg, ...p });
    void vinyl.set(d, p);
  };
  return (
    <fieldset className="prefs-group vinyl-deck">
      <legend>
        Deck {d + 1}{' '}
        <span className="bus-hint" data-status={STATUS[Math.round(status)]}>
          {STATUS[Math.round(status)]}
          {status >= 1 && status <= 2 ? ` (${(rate * 100 - 100).toFixed(1)}%)` : ''}
        </span>
      </legend>
      <label className="prefs-row slider-row">
        <span>Input</span>
        <select value={cfg.deviceId ?? ''} onChange={(e) => update({ deviceId: e.target.value || null })}>
          <option value="">None</option>
          {devices.map((x) => (
            <option key={x.deviceId} value={x.deviceId}>
              {x.label}
            </option>
          ))}
        </select>
        <select value={cfg.firstChannel} onChange={(e) => update({ firstChannel: Number(e.target.value) })} aria-label="Channels">
          {[0, 2, 4, 6].map((c) => (
            <option key={c} value={c}>
              {c + 1}/{c + 2}
            </option>
          ))}
        </select>
      </label>
      <label className="prefs-row slider-row">
        <span>Timecode</span>
        <select value={cfg.timecode} onChange={(e) => update({ timecode: e.target.value })}>
          {VINYL_TIMECODES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <select value={cfg.speed} onChange={(e) => update({ speed: Number(e.target.value) })} aria-label="Speed">
          <option value={1}>33 RPM</option>
          <option value={1.35}>45 RPM</option>
        </select>
      </label>
      <label className="prefs-row slider-row">
        <span>Mode</span>
        <select value={Math.round(mode)} onChange={(e) => setMode(Number(e.target.value))}>
          {MODES.map((m, i) => (
            <option key={m} value={i}>
              {m}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}
