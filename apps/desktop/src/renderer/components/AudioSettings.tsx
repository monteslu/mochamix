/**
 * AudioSettings — assign each output bus (master/booth/headphone) to a device.
 * Follows Mixxx's device→bus model. Uses the engine's router (sinkId via a
 * MediaStream bridge). Device labels are shown (ids aren't stable across reboots);
 * persistence by label can be wired to the main process later.
 */

import { useCallback, useEffect, useState } from 'react';
import type { BusType, OutputDevice } from '@dj/audio-engine';
import { useDj, useControlValue } from '../dj-context.js';
import { MASTER, MasterKeys } from '@dj/control-bus';
import { saveRouting, saveInputs } from '../audio-routing.js';
import { InputManager, type InputDevice } from '@dj/audio-engine';
import { InputKeys } from '@dj/control-bus';

const BUSES: Array<{ id: BusType; label: string; hint: string }> = [
  { id: 'master', label: 'Master / PA', hint: 'main mix to the speakers' },
  { id: 'headphone', label: 'Headphones (cue)', hint: 'PFL/cue monitor' },
  { id: 'booth', label: 'Booth', hint: 'booth monitor (own gain)' },
];

export function AudioSettings({
  onClose,
  embedded = false,
}: {
  onClose?: () => void;
  embedded?: boolean;
}): React.JSX.Element {
  const { engine, bus, started, start } = useDj();
  const split = useControlValue(MASTER, MasterKeys.headSplit);
  const balance = useControlValue(MASTER, MasterKeys.balance);
  const delays = {
    master: useControlValue(MASTER, MasterKeys.delay),
    headphone: useControlValue(MASTER, MasterKeys.headDelay),
    booth: useControlValue(MASTER, MasterKeys.boothDelay),
  };
  const DELAY_KEY: Record<BusType, string> = { master: MasterKeys.delay, headphone: MasterKeys.headDelay, booth: MasterKeys.boothDelay };
  const [latencyPref, setLatencyPref] = useState('interactive');
  const [latency, setLatency] = useState<ReturnType<typeof engine.latencyMs>>(null);
  useEffect(() => {
    void window.dj.settingsGet('audioLatency').then((v) => v && setLatencyPref(v));
    const t = setInterval(() => setLatency(engine.latencyMs()), 1000);
    setLatency(engine.latencyMs());
    return () => clearInterval(t);
  }, [engine]);
  const [devices, setDevices] = useState<OutputDevice[]>([]);
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      if (!started) {
        await start();
      }
      // enumerateDevices needs a prior getUserMedia/gesture for labels; the audio
      // start covers the gesture. Labels may be blank until mic permission, but
      // device switching still works by id.
      const list = await engine.listOutputDevices();
      setDevices([{ deviceId: 'default', label: 'System default' }, ...list]);
      const a: Record<string, string> = {};
      for (const b of BUSES) {
        a[b.id] = engine.getOutputDevice(b.id);
      }
      setAssignments(a);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [engine, started, start]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const assign = useCallback(
    async (bus: BusType, deviceId: string) => {
      try {
        await engine.setOutputDevice(bus, deviceId);
        setAssignments((a) => ({ ...a, [bus]: deviceId }));
        void saveRouting(engine);
        setError(null);
      } catch (e) {
        setError(`Could not route ${bus} to that device: ${e}`);
      }
    },
    [engine],
  );

  const body = (
    <>
        {!embedded && (
          <header className="modal-header">
            <h2>Audio Output Routing</h2>
            <button className="tiny" onClick={onClose}>
              ✕
            </button>
          </header>
        )}
        <p className="modal-note">
          Send each bus to a different sound card — e.g. Master to the PA, Headphones to a USB
          interface for cueing. One engine clock, Mixxx-style.
        </p>
        {error && <p className="library-error">{error}</p>}
        <div className="bus-routes">
          {BUSES.map((b) => (
            <div key={b.id} className="bus-route">
              <label>
                <span className="bus-label">{b.label}</span>
                <span className="bus-hint">{b.hint}</span>
              </label>
              <select
                value={assignments[b.id] ?? 'default'}
                onChange={(e) => void assign(b.id, e.target.value)}
              >
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
              </select>
              <label className="bus-delay" title="Output delay compensation (ms)">
                <input
                  type="number"
                  min={0}
                  max={500}
                  step={1}
                  value={Math.round(delays[b.id])}
                  onChange={(e) => bus.set(MASTER, DELAY_KEY[b.id], Number(e.target.value) || 0)}
                />
                <span>ms delay</span>
              </label>
            </div>
          ))}
        </div>
        <button className="tiny" onClick={() => void refresh()}>
          ↻ rescan devices
        </button>

        <InputsSection />
        <RecordingFormatRow />

        <div className="audio-extra">
          <label className="prefs-row">
            <input type="checkbox" checked={split > 0.5} onChange={(e) => bus.set(MASTER, MasterKeys.headSplit, e.target.checked ? 1 : 0)} />
            <span>
              Split cue
              <small>Headphones: cue (PFL) in the left ear, master in the right, both mono.</small>
            </span>
          </label>
          <label className="prefs-row slider-row">
            <span>
              Master balance <small>{balance === 0 ? 'center' : balance < 0 ? `L ${Math.round(-balance * 100)}%` : `R ${Math.round(balance * 100)}%`}</small>
            </span>
            <input
              type="range"
              min={-1}
              max={1}
              step={0.01}
              value={balance}
              onChange={(e) => bus.set(MASTER, MasterKeys.balance, Number(e.target.value))}
              onDoubleClick={() => bus.set(MASTER, MasterKeys.balance, 0)}
            />
          </label>
          <label className="prefs-row slider-row">
            <span>
              Audio latency
              <small>
                {latency
                  ? `now ${(latency.base + latency.output).toFixed(1)} ms (graph ${latency.base.toFixed(1)} + device ${latency.output.toFixed(1)}) at ${latency.sampleRate / 1000} kHz`
                  : 'starts with audio'}
                . Lower is tighter but can crackle on slow machines; applies after restart.
              </small>
            </span>
            <select
              value={latencyPref}
              onChange={(e) => {
                setLatencyPref(e.target.value);
                void window.dj.settingsSet('audioLatency', e.target.value);
              }}
            >
              <option value="interactive">Lowest (interactive)</option>
              <option value="balanced">Balanced</option>
              <option value="playback">Safe (playback)</option>
            </select>
          </label>
        </div>
    </>
  );

  if (embedded) {
    return <div className="audio-settings embedded">{body}</div>;
  }
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal audio-settings" onClick={(e) => e.stopPropagation()}>
        {body}
      </div>
    </div>
  );
}

/** Mic + aux inputs: device per channel, plus the talkover ducking mode/strength. */
function InputsSection(): React.JSX.Element {
  const { engine, bus } = useDj();
  const [devices, setDevices] = useState<InputDevice[]>([]);
  const [assigned, setAssigned] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const ducking = useControlValue(MASTER, MasterKeys.talkoverDucking);
  const strength = useControlValue(MASTER, MasterKeys.duckStrength);

  const refresh = useCallback(async () => {
    setDevices(await InputManager.listInputs());
    const a: Record<string, string> = {};
    for (const c of engine.inputs?.groups() ?? []) a[c.group] = c.deviceId ?? '';
    setAssigned(a);
  }, [engine]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const assign = async (group: string, id: string) => {
    try {
      await engine.inputs?.setDevice(group, id || null);
      setAssigned((a) => ({ ...a, [group]: id }));
      setErr(null);
      void saveInputs(engine);
      void refresh(); // labels appear once a mic permission was granted
    } catch (e) {
      setErr(`Could not open that input: ${String(e)}`);
    }
  };

  const channels = engine.inputs?.groups() ?? [];
  return (
    <div className="audio-extra">
      <h4 className="prefs-subhead">Inputs</h4>
      {err && <p className="library-error">{err}</p>}
      <div className="bus-routes">
        {channels.map((c) => (
          <div key={c.group} className="bus-route">
            <label>
              <span className="bus-label">{c.group.replace(/[[\]]/g, '').replace('Auxiliary', 'Aux ')}</span>
              <span className="bus-hint">{c.isMic ? 'mic: TALK puts it on air' : 'line in: ON sends it to the mix'}</span>
            </label>
            <select value={assigned[c.group] ?? ''} onChange={(e) => void assign(c.group, e.target.value)}>
              <option value="">None</option>
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
            <InputMeter group={c.group} />
          </div>
        ))}
      </div>
      <label className="prefs-row slider-row">
        <span>
          Talkover ducking
          <small>Lower the music while you talk on a mic.</small>
        </span>
        <select value={String(Math.round(ducking))} onChange={(e) => bus.set(MASTER, MasterKeys.talkoverDucking, Number(e.target.value))}>
          <option value="0">Off</option>
          <option value="1">Auto (while you are heard)</option>
          <option value="2">Manual (whenever TALK is on)</option>
        </select>
      </label>
      <label className="prefs-row slider-row">
        <span>
          Duck strength <small>music drops to {Math.round((1 - strength) * 100)}%</small>
        </span>
        <input type="range" min={0} max={1} step={0.05} value={strength} onChange={(e) => bus.set(MASTER, MasterKeys.duckStrength, Number(e.target.value))} />
      </label>
    </div>
  );
}

function InputMeter({ group }: { group: string }): React.JSX.Element {
  const v = useControlValue(group, InputKeys.vuMeter);
  return (
    <span className="input-meter" title="input level">
      <span style={{ width: `${Math.round(v * 100)}%` }} />
    </span>
  );
}

function RecordingFormatRow(): React.JSX.Element {
  const { recording } = useDj();
  const [fmt, setFmt] = useState(recording.format);
  return (
    <div className="audio-extra">
      <label className="prefs-row slider-row">
        <span>
          Recording format
          <small>The REC button saves the master mix in this format, with a .cue sheet of the tracks played.</small>
        </span>
        <select
          value={fmt}
          onChange={(e) => {
            const f = e.target.value as typeof fmt;
            recording.format = f;
            setFmt(f);
            void window.dj.settingsSet('recordingFormat', f);
          }}
        >
          <option value="wav">WAV (lossless, large)</option>
          <option value="flac">FLAC (lossless, compressed)</option>
          <option value="mp3">MP3 320 kbps</option>
          <option value="m4a">AAC 256 kbps (.m4a)</option>
          <option value="ogg">Opus 192 kbps (.ogg)</option>
        </select>
      </label>
    </div>
  );
}
