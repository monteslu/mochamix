import { describe, it, expect } from 'vitest';
import cfg from './keyboard/en_US.kbd.cfg?raw';
import { ControlBus, standardControls } from '@dj/control-bus';
import { parseKbdCfg, normalizeShortcut, shortcutFromEvent, buildKeymap, writeKbdCfg } from './keyboard-mapping.js';

const ev = (key: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) => ({
  key,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  ...mods,
});

describe('keyboard mapping (.kbd.cfg)', () => {
  it('parses the bundled Mixxx en_US layout', () => {
    const b = parseKbdCfg(cfg);
    expect(b).toContainEqual({ group: '[Channel1]', key: 'play', shortcut: 'D' });
    expect(b).toContainEqual({ group: '[Channel1]', key: 'cue_set', shortcut: 'Shift+D' });
    expect(b).toContainEqual({ group: '[Channel2]', key: 'hotcue_1_clear', shortcut: 'Shift+M' });
    expect(b).toContainEqual({ group: '[Channel1]', key: 'rate_temp_up', shortcut: 'F4' });
  });

  it('normalizes shortcuts and matches browser key events', () => {
    expect(normalizeShortcut('shift+d')).toBe('Shift+D');
    expect(normalizeShortcut('Alt+Shift+Left')).toBe('Alt+Shift+Left');
    expect(shortcutFromEvent(ev('D', { shiftKey: true }))).toBe('Shift+D');
    expect(shortcutFromEvent(ev('ArrowLeft', { altKey: true, shiftKey: true }))).toBe('Alt+Shift+Left');
    expect(shortcutFromEvent(ev('!', { shiftKey: true }))).toBe(normalizeShortcut('Shift+!'));
    expect(shortcutFromEvent(ev(';'))).toBe(';');
    expect(shortcutFromEvent(ev('Shift', { shiftKey: true }))).toBe('');
  });

  it('builds actions only for controls that exist; toggles vs momentary vs knob steps', () => {
    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const map = buildKeymap(parseKbdCfg(cfg), (g, k) => bus.registration(g, k) !== undefined);
    expect(map.get('D')).toEqual([{ type: 'toggle', group: '[Channel1]', key: 'play' }]);
    expect(map.get('F')).toEqual([{ type: 'press', group: '[Channel1]', key: 'cue_default' }]);
    expect(map.get('H')).toEqual([{ type: 'step', group: '[Master]', key: 'crossfader', fraction: 0.1 }]);
    expect(map.get('Shift+G')).toEqual([{ type: 'step', group: '[Master]', key: 'crossfader', fraction: -0.01 }]);
    // vinyl control does not exist here: no action bound
    expect(map.get('Ctrl+J')).toBeUndefined();
  });

  it('round-trips through writeKbdCfg', () => {
    const b = parseKbdCfg(cfg);
    expect(parseKbdCfg(writeKbdCfg(b))).toEqual(b);
  });
});
