/**
 * MappingEditor — clone + customize controller mappings in-app (Mixxx's mapping editor,
 * sans MIDI-learn for now). Pick a bundled Mixxx mapping, clone it into an editable USER
 * copy, then remap what each MIDI control drives (group + key) and save. User mappings
 * persist in userData/controllers as standard .midi.xml, so they're portable.
 *
 * Editing targets the control BINDINGS (group/key). Script-bound controls show their
 * function name (read-only — editing JS handlers is out of scope here).
 */

import { useCallback, useEffect, useState } from 'react';
import {
  parseMidiMapping,
  serializeMapping,
  applyLearned,
  learnedKind,
  emptyMapping,
  type MidiMapping,
} from '@dj/controller-host';
import { useDj } from '../dj-context.js';

// Common control groups + keys to suggest in the editor (not exhaustive — free text too).
const GROUPS = [
  '[Channel1]',
  '[Channel2]',
  '[Master]',
  '[Playlist]',
  '[Library]',
  '[QuickEffectRack1_[Channel1]]',
  '[QuickEffectRack1_[Channel2]]',
  '[EffectRack1_EffectUnit1]',
  '[EffectRack1_EffectUnit2]',
  '[Microphone]',
];
const COMMON_KEYS = [
  'play',
  'cue_default',
  'volume',
  'rate',
  'pregain',
  'pfl',
  'keylock',
  'sync_enabled',
  'beatsync',
  'hotcue_1_activate',
  'loop_in',
  'loop_out',
  'reloop_toggle',
  'jog',
  'wheel',
  'crossfader',
  'filterLow',
  'filterMid',
  'filterHigh',
  'super1',
  'beatloop_activate',
  'beatlooproll_activate',
  'beatjump_forward',
  'beatjump_backward',
  'slip_enabled',
  'bpm_tap',
  'LoadSelectedTrack',
  'MoveVertical',
  ...Array.from({ length: 8 }, (_, i) => `hotcue_${i + 1}_activate`).slice(1),
];

function hex(n: number): string {
  return '0x' + n.toString(16).toUpperCase().padStart(2, '0');
}

export function MappingEditor(): React.JSX.Element {
  const [bundled, setBundled] = useState<Array<{ file: string; name: string }>>([]);
  const [userMaps, setUserMaps] = useState<Array<{ file: string; name: string }>>([]);
  const [editing, setEditing] = useState<{ file: string; mapping: MidiMapping } | null>(null);
  const [status, setStatus] = useState('');
  const { controllers } = useDj();
  const [learnTarget, setLearnTarget] = useState({ group: '[Channel1]', key: 'play' });
  const [learning, setLearning] = useState(false);

  // MIDI learn: press/move a control on the hardware → bind it to the chosen target.
  const learn = useCallback(async () => {
    if (!editing) return;
    setLearning(true);
    setStatus(`Waiting: press or move the control for ${learnTarget.group} ${learnTarget.key}…`);
    try {
      const { device, messages } = await controllers.learnNext();
      const kind = learnedKind(messages);
      const first = messages[0]!;
      const mapping = applyLearned(editing.mapping, first, learnTarget, kind);
      setEditing({ ...editing, mapping });
      setStatus(
        `Learned ${kind} ${hex(first.status)} ${hex(first.midino)} on "${device}" → ${learnTarget.group} ${learnTarget.key}. Save to keep it.`,
      );
    } catch (e) {
      setStatus(String(e instanceof Error ? e.message : e));
    } finally {
      setLearning(false);
    }
  }, [controllers, editing, learnTarget]);


  const refreshUser = useCallback(async () => {
    setUserMaps(await window.dj.userControllersList());
  }, []);

  const newFromScratch = useCallback(async () => {
    const file = `learned-${Date.now()}.custom.midi.xml`;
    const mapping = emptyMapping('My controller (learned)');
    await window.dj.userControllersSave(file, serializeMapping(mapping));
    await refreshUser();
    setEditing({ file, mapping });
    setStatus('New empty mapping: pick a control below and press Learn, one at a time.');
  }, [refreshUser]);

  useEffect(() => {
    void (async () => {
      setBundled(await window.dj.controllersList());
      await refreshUser();
    })();
  }, [refreshUser]);

  // Clone a bundled mapping → an editable user copy.
  const clone = useCallback(
    async (file: string, name: string) => {
      const xml = await window.dj.controllersReadFile(file);
      if (!xml) return;
      const mapping = parseMidiMapping(xml);
      mapping.name = `${name} (custom)`;
      const userFile = file.replace(/\.midi\.xml$/, '') + '.custom.midi.xml';
      await window.dj.userControllersSave(userFile, serializeMapping(mapping));
      await refreshUser();
      setEditing({ file: userFile, mapping });
      setStatus(`Cloned "${name}" → editable copy.`);
    },
    [refreshUser],
  );

  const openUser = useCallback(async (file: string) => {
    const xml = await window.dj.userControllersRead(file);
    if (!xml) return;
    setEditing({ file, mapping: parseMidiMapping(xml) });
    setStatus('');
  }, []);

  const save = useCallback(async () => {
    if (!editing) return;
    await window.dj.userControllersSave(editing.file, serializeMapping(editing.mapping));
    await refreshUser();
    setStatus('Saved.');
  }, [editing, refreshUser]);

  const removeUser = useCallback(
    async (file: string) => {
      if (!window.confirm(`Delete mapping "${file}"?`)) return;
      await window.dj.userControllersDelete(file);
      if (editing?.file === file) setEditing(null);
      await refreshUser();
    },
    [editing, refreshUser],
  );

  // Mutate a control binding in the editing mapping (immutably for React).
  const setControl = (i: number, patch: { group?: string; key?: string }) => {
    if (!editing) return;
    const controls = editing.mapping.controls.map((c, idx) => (idx === i ? { ...c, ...patch } : c));
    setEditing({ ...editing, mapping: { ...editing.mapping, controls } });
  };

  return (
    <div className="prefs-panel mapping-editor">
      <h3>Custom Controller Mappings</h3>
      <p className="prefs-note" style={{ marginTop: 0, borderTop: 'none', paddingTop: 0 }}>
        Clone a Mixxx mapping into an editable copy, then remap what each MIDI control does.
        Custom mappings are saved as standard .midi.xml and appear in the Controllers picker.
      </p>

      {!editing && (
        <>
          {userMaps.length > 0 && (
            <>
              <h4>Your mappings</h4>
              <ul className="prefs-dirs">
                {userMaps.map((m) => (
                  <li key={m.file} className="prefs-dir">
                    <span className="prefs-dir-path">{m.name}</span>
                    <span style={{ display: 'flex', gap: 6 }}>
                      <button className="tiny" onClick={() => void openUser(m.file)}>
                        edit
                      </button>
                      <button className="tiny" onClick={() => void removeUser(m.file)}>
                        delete
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}

          <h4>Learn a mapping</h4>
          <button onClick={() => void newFromScratch()}>＋ New mapping from scratch (MIDI learn)</button>

          <h4>Clone a mapping</h4>
          <select
            className="mapping-clone-select"
            defaultValue=""
            onChange={(e) => {
              const m = bundled.find((b) => b.file === e.target.value);
              if (m) void clone(m.file, m.name);
              e.target.value = '';
            }}
          >
            <option value="" disabled>
              Pick a Mixxx mapping to clone…
            </option>
            {bundled.map((m) => (
              <option key={m.file} value={m.file}>
                {m.name}
              </option>
            ))}
          </select>
        </>
      )}

      {editing && (
        <>
          <div className="mapping-edit-head">
            <input
              className="mapping-name"
              value={editing.mapping.name}
              onChange={(e) =>
                setEditing({ ...editing, mapping: { ...editing.mapping, name: e.target.value } })
              }
            />
            <span style={{ display: 'flex', gap: 6 }}>
              <button onClick={() => void save()}>Save</button>
              <button className="tiny" onClick={() => setEditing(null)}>
                Close
              </button>
            </span>
          </div>
          <div className="mapping-learn">
            <input
              list="mapping-groups"
              value={learnTarget.group}
              onChange={(e) => setLearnTarget((t) => ({ ...t, group: e.target.value }))}
              title="Control group"
            />
            <input
              list="mapping-keys"
              value={learnTarget.key}
              onChange={(e) => setLearnTarget((t) => ({ ...t, key: e.target.value }))}
              title="Control key"
            />
            <button disabled={learning} onClick={() => void learn()} title="Then press or move the control on your controller">
              {learning ? 'listening…' : '🎹 Learn'}
            </button>
          </div>
          <div className="mapping-table-wrap">
            <table className="mapping-table">
              <thead>
                <tr>
                  <th>MIDI</th>
                  <th>Group</th>
                  <th>Control / Key</th>
                </tr>
              </thead>
              <tbody>
                {editing.mapping.controls.map((c, i) => (
                  <tr key={i}>
                    <td className="mapping-midi">
                      {hex(c.status)} {hex(c.midino)}
                    </td>
                    <td>
                      <input
                        list="mapping-groups"
                        value={c.group}
                        onChange={(e) => setControl(i, { group: e.target.value })}
                      />
                    </td>
                    <td>
                      {c.isScript ? (
                        <span className="mapping-script" title="Script-bound (edit the JS, not here)">
                          ƒ {c.key}
                        </span>
                      ) : (
                        <input
                          list="mapping-keys"
                          value={c.key}
                          onChange={(e) => setControl(i, { key: e.target.value })}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <datalist id="mapping-groups">
              {GROUPS.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
            <datalist id="mapping-keys">
              {COMMON_KEYS.map((k) => (
                <option key={k} value={k} />
              ))}
            </datalist>
          </div>
        </>
      )}

      {status && <p className="bus-hint">{status}</p>}
    </div>
  );
}
