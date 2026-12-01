/**
 * KeyboardSettings: the "Keyboard" preferences tab. Enable/disable computer-keyboard
 * control, see every active shortcut, and edit the mapping as Mixxx .kbd.cfg text (paste a
 * Mixxx layout, or tweak the default). Saved to settings ('keyboardMapping').
 */

import { useMemo, useState } from 'react';
import { useDj } from '../dj-context.js';
import { DEFAULT_KBD_CFG } from '../keyboard-service.js';
import { parseKbdCfg } from '../keyboard-mapping.js';

export function KeyboardSettings(): React.JSX.Element {
  const { keyboard } = useDj();
  const [enabled, setEnabled] = useState(keyboard.enabled);
  const [editing, setEditing] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const active = useMemo(() => keyboard.activeBindings(), [keyboard, version]);

  const toggle = (on: boolean) => {
    keyboard.enabled = on;
    setEnabled(on);
    void window.dj.settingsSet('keyboardEnabled', on ? '1' : '0');
  };

  const openEditor = async () => {
    setEditing((await window.dj.settingsGet('keyboardMapping')) || DEFAULT_KBD_CFG);
  };

  const save = (text: string) => {
    const n = parseKbdCfg(text).length;
    if (!n) {
      setStatus('No bindings found: check the [Group] / control key lines.');
      return;
    }
    keyboard.setMapping(text);
    void window.dj.settingsSet('keyboardMapping', text);
    setEditing(null);
    setVersion((v) => v + 1);
    setStatus(`Saved ${n} bindings.`);
  };

  const reset = () => {
    keyboard.setMapping(DEFAULT_KBD_CFG);
    void window.dj.settingsSet('keyboardMapping', '');
    setEditing(null);
    setVersion((v) => v + 1);
    setStatus('Restored the default (Mixxx en_US) layout.');
  };

  const groups = new Map<string, typeof active>();
  for (const b of active) {
    if (!groups.has(b.group)) groups.set(b.group, []);
    groups.get(b.group)!.push(b);
  }

  return (
    <div className="prefs-panel">
      <label className="prefs-row" style={{ marginTop: 0 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => toggle(e.target.checked)} />
        <span>
          Keyboard shortcuts
          <small>Control the decks from the computer keyboard (Mixxx-compatible layout; ignored while typing in a field).</small>
        </span>
      </label>

      {editing != null ? (
        <div className="kbd-editor">
          <textarea value={editing} onChange={(e) => setEditing(e.target.value)} spellCheck={false} />
          <div className="prefs-dir-actions">
            <button onClick={() => save(editing)}>Save mapping</button>
            <button onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="prefs-dir-actions">
          <button onClick={() => void openEditor()}>Edit mapping (.kbd.cfg)…</button>
          <button onClick={reset}>Restore default</button>
          {status && <span className="bus-hint">{status}</span>}
        </div>
      )}

      <div className="kbd-list">
        {[...groups].map(([g, bs]) => (
          <section key={g}>
            <h4>{g}</h4>
            <dl>
              {bs.map((b) => (
                <div key={`${b.key}-${b.shortcut}`} className="kbd-row">
                  <dt>{b.key}</dt>
                  <dd>
                    <kbd>{b.shortcut}</kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}
