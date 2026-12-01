/**
 * MIDI learn (Mixxx's learning wizard, simplified): capture the next message a controller
 * sends and turn it into a mapping entry for a chosen control. Pure helpers here; the app
 * listens on the Web MIDI inputs and edits the user's .midi.xml.
 */

import type { MidiInputControl, MidiMapping, MidiOutputControl } from './midi-mapping.js';

export interface LearnedMessage {
  status: number;
  midino: number;
  value: number;
}

/** A message worth learning from: note-on with velocity, or a control change. Note-offs
 *  (and note-on velocity 0) are the release of a press that was already captured. */
export function isLearnable(status: number, value: number): boolean {
  const type = status & 0xf0;
  if (type === 0x90) return value > 0;
  return type === 0xb0;
}

/** Button vs continuous: a note is a button; a CC is a knob/fader unless it only ever
 *  sent 0/127 during learning (a CC button). */
export function learnedKind(msgs: readonly LearnedMessage[]): 'button' | 'knob' {
  const first = msgs[0];
  if (!first) return 'button';
  if ((first.status & 0xf0) === 0x90) return 'button';
  return msgs.every((m) => m.value === 0 || m.value === 127) ? 'button' : 'knob';
}

/**
 * Add (or replace) the binding of a learned control in a mapping. A button also gets an
 * LED output on the same status/midino (lit while the control is on), the way most
 * controllers light their buttons.
 */
export function applyLearned(
  mapping: MidiMapping,
  msg: Pick<LearnedMessage, 'status' | 'midino'>,
  target: { group: string; key: string },
  kind: 'button' | 'knob',
): MidiMapping {
  const same = (c: { status: number; midino: number }) => c.status === msg.status && c.midino === msg.midino;
  const control: MidiInputControl = {
    group: target.group,
    key: target.key,
    status: msg.status,
    midino: msg.midino,
    options: kind === 'button' ? { button: true } : {},
    isScript: false,
  };
  const controls = [...mapping.controls.filter((c) => !same(c)), control];
  // a note-on button: also bind the matching note-off (release) so momentary controls let go
  if (kind === 'button' && (msg.status & 0xf0) === 0x90) {
    const off = { ...control, status: 0x80 | (msg.status & 0x0f) };
    const idx = controls.findIndex((c) => c.status === off.status && c.midino === off.midino);
    if (idx >= 0) controls.splice(idx, 1);
    controls.push(off);
  }
  let outputs = mapping.outputs;
  if (kind === 'button') {
    const led: MidiOutputControl = {
      group: target.group,
      key: target.key,
      status: msg.status,
      midino: msg.midino,
      on: 0x7f,
      off: 0x00,
      min: 0.5,
      max: 1,
    };
    outputs = [...outputs.filter((o) => !same(o)), led];
  }
  return { ...mapping, controls, outputs };
}

/** An empty user mapping to learn into from scratch. */
export function emptyMapping(name: string): MidiMapping {
  return { name, scriptFiles: [], controls: [], outputs: [], settings: {} };
}
