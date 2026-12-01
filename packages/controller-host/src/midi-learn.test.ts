import { describe, it, expect } from 'vitest';
import { ControlBus, standardControls } from '@dj/control-bus';
import { MidiRouter } from './midi-router.js';
import { EngineApi } from './engine-api.js';
import { parseMidiMapping, serializeMapping } from './midi-mapping.js';
import { isLearnable, learnedKind, applyLearned, emptyMapping } from './midi-learn.js';

describe('MIDI learn', () => {
  it('learns from note-on and CC, not from releases', () => {
    expect(isLearnable(0x90, 127)).toBe(true);
    expect(isLearnable(0x90, 0)).toBe(false);
    expect(isLearnable(0x80, 0)).toBe(false);
    expect(isLearnable(0xb3, 10)).toBe(true);
  });

  it('tells buttons from knobs', () => {
    expect(learnedKind([{ status: 0x90, midino: 1, value: 127 }])).toBe('button');
    expect(learnedKind([{ status: 0xb0, midino: 7, value: 127 }, { status: 0xb0, midino: 7, value: 0 }])).toBe('button');
    expect(learnedKind([{ status: 0xb0, midino: 7, value: 40 }, { status: 0xb0, midino: 7, value: 41 }])).toBe('knob');
  });

  it('a learned button drives the control, releases, lights its LED, and survives save/load', () => {
    let m = applyLearned(emptyMapping('Learned'), { status: 0x91, midino: 0x0b }, { group: '[Channel2]', key: 'pfl' }, 'button');
    m = applyLearned(m, { status: 0xb0, midino: 0x13 }, { group: '[Channel1]', key: 'volume' }, 'knob');
    // re-learning the same physical control replaces the old binding
    m = applyLearned(m, { status: 0xb0, midino: 0x13 }, { group: '[Channel2]', key: 'volume' }, 'knob');
    const reloaded = parseMidiMapping(serializeMapping(m));
    expect(reloaded.controls.filter((c) => c.midino === 0x13)).toHaveLength(1);

    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const sent: number[][] = [];
    const router = new MidiRouter({
      bus,
      engine: new EngineApi({ bus, log: () => {} }),
      mapping: reloaded,
      scripts: {},
      send: (s, n, v) => sent.push([s, n, v]),
    });
    router.handleMessage(0xb0, 0x13, 127);
    expect(bus.get('[Channel2]', 'volume')).toBeCloseTo(1, 2);
    router.handleMessage(0xb0, 0x13, 0);
    expect(bus.get('[Channel2]', 'volume')).toBeCloseTo(0, 2);
    bus.set('[Channel2]', 'pfl', 1);
    expect(sent).toContainEqual([0x91, 0x0b, 0x7f]); // the LED follows the control
  });
});
