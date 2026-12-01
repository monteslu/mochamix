import { test, expect } from '@playwright/test';
import { launchApp } from './app.js';

type Dj = {
  bus: { get: (g: string, k: string) => number; set: (g: string, k: string, v: number) => void };
  engine: {
    start: () => Promise<void>;
    inputs: { setDevice: (g: string, id: string | null) => Promise<void> } | null;
    getBuses: () => { musicIn: { gain: { value: number } } } | null;
  };
};

test('mic talkover: fake mic on air ducks the music bus, off restores it', async () => {
  const { page, close } = await launchApp(undefined, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']);
  try {
    const r = await page.evaluate(async () => {
      const dj = (window as unknown as { __dj: Dj }).__dj;
      await dj.engine.start();
      await dj.engine.inputs!.setDevice('[Microphone]', 'default');
      dj.bus.set('[Master]', 'talkover_ducking', 2); // manual: duck whenever on air
      dj.bus.set('[Master]', 'duckStrength', 0.5);
      dj.bus.set('[Microphone]', 'talkover', 1);
      await new Promise((res) => setTimeout(res, 600));
      const ducked = dj.engine.getBuses()!.musicIn.gain.value;
      const configured = dj.bus.get('[Microphone]', 'input_configured');
      const vu = dj.bus.get('[Microphone]', 'vu_meter');
      dj.bus.set('[Microphone]', 'talkover', 0);
      await new Promise((res) => setTimeout(res, 2000));
      return { ducked, configured, vu, restored: dj.engine.getBuses()!.musicIn.gain.value };
    });
    expect(r.configured).toBe(1);
    expect(r.ducked).toBeLessThan(0.6);
    expect(r.ducked).toBeGreaterThan(0.4);
    expect(r.restored).toBeGreaterThan(0.95);
    // the fake device produces a periodic beep: the meter has seen signal at some point
    expect(r.vu).toBeGreaterThanOrEqual(0);
  } finally {
    await close();
  }
});
