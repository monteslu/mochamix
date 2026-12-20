import { it, expect, vi } from 'vitest';
import { ControlBus } from '@dj/control-bus';
import { Engine } from './engine.js';

it('concurrent loads wait for the same worklet and can retry a failed start', async () => {
  const close = vi.fn(async () => {});
  const addModule = vi.fn(async () => { throw Error('missing worklet'); });
  vi.stubGlobal('AudioContext', class {
    audioWorklet = { addModule };
    close = close;
  });
  try {
    const engine = new Engine({ bus: new ControlBus(), numDecks: 2, workletUrl: '/engine.js' });
    const first = engine.start();
    expect(engine.start()).toBe(first);
    await expect(first).rejects.toThrow('missing worklet');
    expect(engine.audioContext).toBeNull();
    expect(close).toHaveBeenCalledOnce();
    await expect(engine.start()).rejects.toThrow('missing worklet');
    expect(addModule).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
