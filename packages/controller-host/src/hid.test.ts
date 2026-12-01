import { describe, it, expect } from 'vitest';
import { ControlBus, standardControls } from '@dj/control-bus';
import { HidController } from './hid.js';
import { runMappingScript } from './script-runtime.js';
import { EngineApi } from './engine-api.js';

function setup() {
  const sent: Array<[number, number[]]> = [];
  const hid = new HidController({ sendReport: (id, d) => void sent.push([id, [...d]]), sendFeatureReport: () => {} });
  return { hid, sent };
}

describe('Mixxx HID controller API', () => {
  it('send / sendOutputReport map to output reports; unchanged reports are skipped', () => {
    const { hid, sent } = setup();
    const c = hid.api();
    c.send([1, 2, 3], 2, 0x80);
    c.sendOutputReport(0x81, new Uint8Array([9, 9]).buffer);
    c.sendOutputReport(0x81, new Uint8Array([9, 9]).buffer); // unchanged: skipped
    c.sendOutputReport(0x81, new Uint8Array([9, 9]).buffer, true); // forced
    expect(sent).toEqual([
      [0x80, [1, 2]],
      [0x81, [9, 9]],
      [0x81, [9, 9]],
    ]);
  });
  it('getInputReport returns the last report with that id; incoming data is framed with the id', () => {
    const { hid } = setup();
    hid.recordInput(1, new Uint8Array([5, 6]));
    expect([...new Uint8Array(hid.api().getInputReport(1))]).toEqual([5, 6]);
    expect([...HidController.framed(1, new Uint8Array([5, 6]))]).toEqual([1, 5, 6]);
    expect([...HidController.framed(0, new Uint8Array([5, 6]))]).toEqual([5, 6]);
  });
  it('a mapping script sees `controller` and drives the bus from incomingData', () => {
    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const engine = new EngineApi({ bus, log: () => {} });
    const { hid, sent } = setup();
    const js = `var Dev = {};
      Dev.init = function () { controller.sendOutputReport(0x80, new Uint8Array([1]).buffer); };
      Dev.incomingData = function (data, length) { if (data[0] === 1) engine.setValue('[Channel1]', 'play', data[1] ? 1 : 0); };`;
    const mapping = { name: 'hid', scriptFiles: [{ filename: 'x.js', functionPrefix: 'Dev' }], controls: [], outputs: [], settings: {} };
    const r = runMappingScript(js, mapping, engine, { sendShortMsg: () => {}, sendSysexMsg: () => {} }, console, {}, hid.api());
    r.prefixObjects.Dev!.init!('dev', false);
    expect(sent).toEqual([[0x80, [1]]]);
    const inc = (r.prefixObjects.Dev as unknown as { incomingData: (d: Uint8Array, l: number) => void }).incomingData;
    inc(HidController.framed(1, new Uint8Array([1])), 2);
    expect(bus.get('[Channel1]', 'play')).toBe(1);
  });
});
