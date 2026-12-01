/**
 * Keyboard mapping: Mixxx `.kbd.cfg` compatible. A config is `[Group]` sections of
 * `control_key Shortcut` lines (e.g. `play d`, `cue_set Shift+d`, `rate_temp_up F4`).
 * The bundled default is Mixxx's en_US layout (GPL, see keyboard/en_US.kbd.cfg), so a Mixxx
 * user's muscle memory works unchanged.
 *
 * Semantics follow Mixxx's keyboard event filter: a key press sends 1 and the release sends
 * 0 (momentary controls like cue_default / hotcue_N_activate / rate_temp_*), except TOGGLE
 * controls (play, pfl, sync_enabled, keylock, ...) which flip on press. `*_up` / `*_down`
 * (and `_small`) on a knob control step it by 1/10 (1/100) of its range. Pure logic here;
 * keyboard-service.ts wires it to the DOM.
 */

export interface KeyBinding {
  group: string;
  key: string;
  /** Normalized shortcut, e.g. "Shift+D", "Ctrl+Alt+Y", "F1", "Left", "Space". */
  shortcut: string;
}

/** Parse a .kbd.cfg text into bindings (comments `//` and `#` ignored). */
export function parseKbdCfg(text: string): KeyBinding[] {
  const out: KeyBinding[] = [];
  let group = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      group = `[${sec[1]}]`;
      continue;
    }
    const sp = line.indexOf(' ');
    if (sp <= 0 || !group) continue;
    const key = line.slice(0, sp).trim();
    const shortcut = normalizeShortcut(line.slice(sp + 1).trim());
    if (shortcut) out.push({ group, key, shortcut });
  }
  return out;
}

/** Serialize bindings back to .kbd.cfg (grouped, stable order). */
export function writeKbdCfg(bindings: readonly KeyBinding[]): string {
  const groups = new Map<string, KeyBinding[]>();
  for (const b of bindings) {
    if (!groups.has(b.group)) groups.set(b.group, []);
    groups.get(b.group)!.push(b);
  }
  return [...groups]
    .map(([g, bs]) => `${g}\n${bs.map((b) => `${b.key} ${b.shortcut}`).join('\n')}\n`)
    .join('\n');
}

const MOD_ORDER = ['Ctrl', 'Alt', 'Meta', 'Shift'] as const;
const NAMED: Record<string, string> = {
  arrowleft: 'Left',
  arrowright: 'Right',
  arrowup: 'Up',
  arrowdown: 'Down',
  ' ': 'Space',
  space: 'Space',
  escape: 'Esc',
  esc: 'Esc',
  enter: 'Return',
  return: 'Return',
  backspace: 'Backspace',
  tab: 'Tab',
  delete: 'Del',
  del: 'Del',
  pageup: 'PgUp',
  pagedown: 'PgDown',
  home: 'Home',
  end: 'End',
  insert: 'Ins',
};

function normKey(k: string): string {
  const lower = k.toLowerCase();
  if (NAMED[lower]) return NAMED[lower]!;
  if (/^f\d{1,2}$/.test(lower)) return lower.toUpperCase();
  if (k.length === 1) return k.toUpperCase(); // letters case-insensitive; symbols unchanged
  return k;
}

/** Canonical form: modifiers in a fixed order, key normalized ("shift+d" -> "Shift+D"). */
export function normalizeShortcut(s: string): string {
  if (!s) return '';
  // "Shift++" style: the last segment may itself be "+".
  const parts = s.endsWith('++') ? [...s.slice(0, -2).split('+'), '+'] : s.split('+');
  const key = parts.pop() ?? '';
  const mods = new Set(parts.map((p) => p.trim().toLowerCase()));
  const modStr = MOD_ORDER.filter((m) => mods.has(m.toLowerCase()) || (m === 'Ctrl' && mods.has('control')));
  const k = normKey(key.trim() || (s.endsWith('+') ? '+' : ''));
  return k ? [...modStr, k].join('+') : '';
}

/** The shortcut string for a KeyboardEvent-like object (matches normalizeShortcut). */
export function shortcutFromEvent(e: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }): string {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.metaKey) mods.push('Meta');
  if (e.shiftKey) mods.push('Shift');
  if (['Control', 'Alt', 'Meta', 'Shift'].includes(e.key)) return '';
  return [...mods, normKey(e.key)].join('+');
}

/** Controls that flip on key press (Mixxx ControlPushButton TOGGLE / LONGPRESS_LATCHING). */
export const TOGGLE_KEYS = new Set([
  'play',
  'pfl',
  'sync_enabled',
  'keylock',
  'quantize',
  'slip_enabled',
  'mute',
  'enabled',
  'talkover',
  'passthrough',
  'loop_enabled',
  'reverse',
  'button_parameter1',
  'button_parameter2',
  'button_parameter3',
  'toggle_recording',
  'smart_fader_enabled',
]);

export type KeyAction =
  | { type: 'press'; group: string; key: string }
  | { type: 'toggle'; group: string; key: string }
  | { type: 'step'; group: string; key: string; fraction: number };

/** Resolve a binding to the action a key press performs (`null` = nothing on press). */
export function actionFor(b: KeyBinding, exists: (group: string, key: string) => boolean): KeyAction | null {
  if (exists(b.group, b.key)) {
    return TOGGLE_KEYS.has(b.key) ? { type: 'toggle', group: b.group, key: b.key } : { type: 'press', group: b.group, key: b.key };
  }
  // Knob steps: crossfader_up, pregain_down_small, ...
  const m = /^(.+)_(up|down)(_small)?$/.exec(b.key);
  if (m && exists(b.group, m[1]!)) {
    const sign = m[2] === 'up' ? 1 : -1;
    return { type: 'step', group: b.group, key: m[1]!, fraction: (sign * (m[3] ? 1 : 10)) / 100 };
  }
  return null;
}

/** Build the shortcut -> actions lookup (several controls may share one key). */
export function buildKeymap(
  bindings: readonly KeyBinding[],
  exists: (group: string, key: string) => boolean,
): Map<string, KeyAction[]> {
  const map = new Map<string, KeyAction[]>();
  for (const b of bindings) {
    const a = actionFor(b, exists);
    if (!a) continue;
    if (!map.has(b.shortcut)) map.set(b.shortcut, []);
    map.get(b.shortcut)!.push(a);
  }
  return map;
}
