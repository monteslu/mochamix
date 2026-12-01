/**
 * KeyboardService: drives the control bus from the computer keyboard using a Mixxx
 * .kbd.cfg mapping (keyboard-mapping.ts). Default = Mixxx's en_US layout; a user mapping
 * (settings key 'keyboardMapping', .kbd.cfg text) replaces it; 'keyboardEnabled' = '0'
 * turns it off. Keys typed into inputs never trigger controls.
 */

import type { ControlBus } from '@dj/control-bus';
import defaultCfg from './keyboard/en_US.kbd.cfg?raw';
import { buildKeymap, parseKbdCfg, shortcutFromEvent, type KeyAction, type KeyBinding } from './keyboard-mapping.js';

export const DEFAULT_KBD_CFG: string = defaultCfg;

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export class KeyboardService {
  private keymap = new Map<string, KeyAction[]>();
  private bindings: KeyBinding[] = [];
  /** Momentary actions held down, released on keyup (by physical code, so a modifier
   *  released first still releases the control). */
  private held = new Map<string, KeyAction[]>();
  enabled = true;

  constructor(private readonly bus: ControlBus) {
    this.setMapping(DEFAULT_KBD_CFG);
    window.addEventListener('keydown', this.onDown);
    window.addEventListener('keyup', this.onUp);
    window.addEventListener('blur', this.releaseAll);
  }

  setMapping(cfgText: string): void {
    this.bindings = parseKbdCfg(cfgText);
    this.keymap = buildKeymap(this.bindings, (g, k) => this.bus.registration(g, k) !== undefined);
  }

  /** The active bindings that resolve to real controls (for the preferences list). */
  activeBindings(): KeyBinding[] {
    const live = new Set([...this.keymap.values()].flat().map((a) => `${a.group},${a.key}`));
    return this.bindings.filter((b) => live.has(`${b.group},${b.key}`) || live.has(`${b.group},${b.key.replace(/_(up|down)(_small)?$/, '')}`));
  }

  private onDown = (e: KeyboardEvent): void => {
    if (!this.enabled || isTyping(e.target)) return;
    const actions = this.keymap.get(shortcutFromEvent(e));
    if (!actions) return;
    e.preventDefault();
    if (e.repeat) return; // held keys don't retrigger (Mixxx ignores autorepeat)
    for (const a of actions) {
      if (a.type === 'toggle') {
        this.bus.set(a.group, a.key, this.bus.get(a.group, a.key) > 0.5 ? 0 : 1);
      } else if (a.type === 'press') {
        this.bus.set(a.group, a.key, 1);
      } else {
        const reg = this.bus.registration(a.group, a.key);
        if (!reg) continue;
        const v = this.bus.get(a.group, a.key) + a.fraction * (reg.max - reg.min);
        this.bus.set(a.group, a.key, Math.max(reg.min, Math.min(reg.max, v)));
      }
    }
    const momentary = actions.filter((a) => a.type === 'press');
    if (momentary.length) this.held.set(e.code, momentary);
  };

  private onUp = (e: KeyboardEvent): void => {
    const held = this.held.get(e.code);
    if (!held) return;
    this.held.delete(e.code);
    for (const a of held) this.bus.set(a.group, a.key, 0);
  };

  private releaseAll = (): void => {
    for (const acts of this.held.values()) for (const a of acts) this.bus.set(a.group, a.key, 0);
    this.held.clear();
  };

  dispose(): void {
    this.releaseAll();
    window.removeEventListener('keydown', this.onDown);
    window.removeEventListener('keyup', this.onUp);
    window.removeEventListener('blur', this.releaseAll);
  }
}
