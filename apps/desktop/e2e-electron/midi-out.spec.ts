import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchApp, writeClickWav } from './app.js';

/**
 * MIDI clock + MIDI for light through the real OS MIDI stack: ALSA's "Midi Through" port
 * loops what the app sends back to an input, which the page listens to. Skipped where
 * there is no such port (non-Linux, no ALSA sequencer).
 */
let hasThrough = false;
try {
  hasThrough = execFileSync('aconnect', ['-l'], { encoding: 'utf8' }).includes('Midi Through');
} catch {
  /* no ALSA */
}
test.skip(!hasThrough, 'needs the ALSA Midi Through port');

type Bus = { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };

test('MIDI clock and MIDI for light arrive on a real MIDI port at the deck tempo', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    const track = join(profile, 'click120.wav');
    writeClickWav(track, 40, 120);
    await mcp('deck', { deck: 1, op: 'load', path: track });
    await expect.poll(() => page.evaluate(() => (window as unknown as { __dj: { bus: Bus } }).__dj.bus.get('[Channel1]', 'file_bpm')), { timeout: 30_000 }).toBeCloseTo(120, 0);

    // listen on Midi Through's input, from the page (Web MIDI, sysex not needed)
    const portName = await page.evaluate(async () => {
      const acc = await navigator.requestMIDIAccess();
      const input = [...acc.inputs.values()].find((i) => i.name?.includes('Midi Through'));
      const out = [...acc.outputs.values()].find((o) => o.name?.includes('Midi Through'));
      const log: Array<{ t: number; d: number[] }> = [];
      (window as unknown as { __midiLog: typeof log }).__midiLog = log;
      input!.onmidimessage = (e) => log.push({ t: performance.now(), d: [...(e.data ?? [])] });
      return out!.name!;
    });

    const run = async (setter: 'setMidiClockOutput' | 'setLightingOutput') => {
      await page.evaluate(
        ([s, name]) => {
          (window as unknown as { __midiLog: unknown[] }).__midiLog.length = 0;
          ((window as unknown as { __dj: Record<string, (n: string) => void> }).__dj[s]!)(name);
        },
        [setter, portName] as const,
      );
      await mcp('deck', { deck: 1, op: 'start' });
      await mcp('deck', { deck: 1, op: 'play' });
      await page.waitForTimeout(4000);
      await mcp('deck', { deck: 1, op: 'pause' });
      await page.evaluate((s) => ((window as unknown as { __dj: Record<string, (n: string) => void> }).__dj[s]!)(''), setter);
      return page.evaluate(() => (window as unknown as { __midiLog: Array<{ t: number; d: number[] }> }).__midiLog);
    };

    const clock = await run('setMidiClockOutput');
    const ticks = clock.filter((m) => m.d[0] === 0xf8);
    expect(clock.some((m) => m.d[0] === 0xfa)).toBe(true); // start
    const span = (ticks.at(-1)!.t - ticks[0]!.t) / 1000;
    const rate = (ticks.length - 1) / span; // ticks per second
    console.log(`clock: ${ticks.length} ticks, ${rate.toFixed(1)}/s = ${((rate * 60) / 24).toFixed(2)} BPM`);
    expect((rate * 60) / 24).toBeGreaterThan(117);
    expect((rate * 60) / 24).toBeLessThan(123);

    const light = await run('setLightingOutput');
    const beats = light.filter((m) => m.d[0] === 0x9f && m.d[1] === 36);
    const bars = light.filter((m) => m.d[0] === 0x9f && m.d[1] === 37);
    const gap = (beats.at(-1)!.t - beats[0]!.t) / (beats.length - 1) / 1000;
    console.log(`light: ${beats.length} beat notes (every ${gap.toFixed(3)} s), ${bars.length} bar notes, ${light.filter((m) => (m.d[0]! & 0xf0) === 0xb0).length} level CCs`);
    expect(gap).toBeGreaterThan(0.47);
    expect(gap).toBeLessThan(0.53);
    expect(bars.length).toBeGreaterThanOrEqual(1);
  } finally {
    await close();
  }
});
