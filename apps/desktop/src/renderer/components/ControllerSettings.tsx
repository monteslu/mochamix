/**
 * ControllerSettings — MIDI device picker + mapping loader. Lists Web MIDI input
 * devices and the available mappings, and loads a mapping onto a device. The
 * mappings run through the real Mixxx .midi.xml parser + script runtime, so a
 * mapping calls engine.scratchEnable/Tick/Disable etc. and drives the audio.
 */

import { useEffect, useState } from 'react';
import { useDj } from '../dj-context.js';
import { GENERIC_MIDI_XML, GENERIC_MIDI_JS } from '../mappings/generic-midi.js';
import { MappingEditor } from './MappingEditor.js';


interface MixxxMapping {
  file: string;
  name: string;
  author: string;
}

export function ControllerSettings({
  onClose,
  embedded = false,
}: {
  onClose?: () => void;
  embedded?: boolean;
}): React.JSX.Element {
  const { controllers } = useDj();
  const [inputs, setInputs] = useState<string[]>([]);
  const [device, setDevice] = useState<string>('');
  const [mappings, setMappings] = useState<MixxxMapping[]>([]);
  const [userMaps, setUserMaps] = useState<Array<{ file: string; name: string }>>([]);
  const [selected, setSelected] = useState<string>('generic');
  const [status, setStatus] = useState<string>('');
  const [supported, setSupported] = useState(true);
  const [showEditor, setShowEditor] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { inputs } = await controllers.init();
        if (!live) return;
        setInputs(inputs);
        // Load the full Mixxx mapping catalog (144 controllers) + any user mappings.
        const list = await window.dj.controllersList();
        const user = await window.dj.userControllersList();
        if (!live) return;
        setMappings(list);
        setUserMaps(user);

        // Pre-select the SAVED controller choice so reopening Preferences shows what's
        // actually loaded (this is the bug: the screen always defaulted to the first
        // device + Generic, making a saved selection look lost). Fall back to the first
        // device / Generic only when nothing is saved.
        const saved = await window.dj.controllerConfigGet().catch(() => null);
        if (!live) return;
        const savedDeviceStillPresent = saved?.device && inputs.includes(saved.device);
        setDevice(savedDeviceStillPresent ? saved!.device! : (inputs[0] ?? ''));
        if (saved?.mapping) setSelected(saved.mapping);
        if (inputs.length === 0) setStatus('No MIDI input devices found. Plug in a controller.');
        else if (saved?.mapping) {
          const name =
            list.find((m) => m.file === saved.mapping)?.name ??
            (saved.mapping === 'generic' ? 'Generic MIDI' : saved.mapping);
          setStatus(`Loaded "${name}"${saved.device ? ` on ${saved.device}` : ''}.`);
        }
      } catch {
        if (live) {
          setSupported(false);
          setStatus('Web MIDI is not available in this environment.');
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [controllers]);

  const load = () => {
    void (async () => {
      try {
        if (selected === 'generic') {
          controllers.loadMapping(GENERIC_MIDI_XML, GENERIC_MIDI_JS, device || undefined, device || undefined);
          setStatus(`Loaded "Generic MIDI"${device ? ` on ${device}` : ''}.`);
          // Remember the choice so it auto-loads next launch.
          void window.dj.controllerConfigSet({ mapping: 'generic', device: device || null });
          return;
        }
        const m = mappings.find((x) => x.file === selected);
        const res = await controllers.loadMixxxMapping(selected, true, device || undefined);
        setStatus(
          res
            ? `Loaded "${res.name}"${device ? ` on ${device}` : ''}.`
            : `Failed to load ${m?.name ?? selected}.`,
        );
        if (res) void window.dj.controllerConfigSet({ mapping: selected, device: device || null });
      } catch (e) {
        setStatus(`Failed: ${String(e)}`);
      }
    })();
  };

  const body = (
    <>
        {!embedded && (
          <div className="modal-header">
            <h2>🎛 MIDI Controllers</h2>
            <button className="tiny" onClick={onClose}>
              ✕
            </button>
          </div>
        )}
        <p className="modal-note">
          Pick a MIDI device and a mapping. Mappings use Mixxx&apos;s <code>.midi.xml</code> format
          and run the original controller JS, so jog-wheel scratch and all controls drive the deck.
        </p>

        {supported && (
          <div className="bus-routes">
            <div className="bus-route">
              <label>
                <span className="bus-label">MIDI device</span>
                <span className="bus-hint">Web MIDI input</span>
              </label>
              <select value={device} onChange={(e) => setDevice(e.target.value)}>
                {inputs.length === 0 && <option value="">(none detected)</option>}
                {inputs.map((i) => (
                  <option key={i} value={i}>
                    {i}
                  </option>
                ))}
              </select>
            </div>
            <div className="bus-route">
              <label>
                <span className="bus-label">Mapping</span>
                <span className="bus-hint">{mappings.length} Mixxx controllers</span>
              </label>
              <select value={selected} onChange={(e) => setSelected(e.target.value)}>
                <option value="generic">Generic MIDI (built-in)</option>
                {userMaps.length > 0 && (
                  <optgroup label="Your custom mappings">
                    {userMaps.map((m) => (
                      <option key={m.file} value={m.file}>
                        {m.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="Mixxx controllers">
                  {mappings.map((m) => (
                    <option key={m.file} value={m.file}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="start-audio" onClick={load} disabled={!supported}>
            Load mapping
          </button>
          <button className="tiny" onClick={() => setShowEditor((v) => !v)}>
            {showEditor ? 'close editor' : '✎ create / edit mapping'}
          </button>
          {status && <span className="bus-hint">{status}</span>}
        </div>

        {showEditor && <MappingEditor />}
        <MidiClockRow />
        <MidiOutRow setting="lightingOut" label="MIDI for light out" hint="Lighting cues on MIDI channel 16: note 36 every beat, 37 every bar, 38 every 8-bar phrase, CC 1 = master level. For lighting software and MIDI-to-DMX boxes." />
    </>
  );

  if (embedded) {
    return <div className="controller-settings embedded">{body}</div>;
  }
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        {body}
      </div>
    </div>
  );
}

/** MIDI clock out: pick an output to receive 24-ppqn clock + start/stop at the master tempo. */
function MidiClockRow(): React.JSX.Element {
  const { controllers, setMidiClockOutput } = useDj();
  const [outs, setOuts] = useState<string[]>([]);
  const [sel, setSel] = useState('');
  useEffect(() => {
    void controllers
      .init()
      .then((r) => setOuts(r.outputs))
      .catch(() => setOuts([]));
    void window.dj.settingsGet('midiClockOut').then((v) => setSel(v ?? ''));
  }, [controllers]);
  return (
    <label className="prefs-row slider-row" style={{ marginTop: 14 }}>
      <span>
        MIDI clock out
        <small>Send MIDI clock (24 ppqn, start/stop) at the playing deck's tempo, phase-aligned to its beats, so drum machines, synths, lights or a DAW follow along.</small>
      </span>
      <select
        value={sel}
        onChange={(e) => {
          setSel(e.target.value);
          setMidiClockOutput(e.target.value);
          void window.dj.settingsSet('midiClockOut', e.target.value);
        }}
      >
        <option value="">Off</option>
        {outs.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}

function MidiOutRow({ setting, label, hint }: { setting: 'lightingOut'; label: string; hint: string }): React.JSX.Element {
  const { controllers, setLightingOutput } = useDj();
  const [outs, setOuts] = useState<string[]>([]);
  const [sel, setSel] = useState('');
  useEffect(() => {
    void controllers
      .init()
      .then((r) => setOuts(r.outputs))
      .catch(() => setOuts([]));
    void window.dj.settingsGet(setting).then((v) => setSel(v ?? ''));
  }, [controllers, setting]);
  return (
    <label className="prefs-row slider-row">
      <span>
        {label}
        <small>{hint}</small>
      </span>
      <select
        value={sel}
        onChange={(e) => {
          setSel(e.target.value);
          setLightingOutput(e.target.value);
          void window.dj.settingsSet(setting, e.target.value);
        }}
      >
        <option value="">Off</option>
        {outs.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}
