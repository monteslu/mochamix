/**
 * Vinyl control (DVS) setup per deck: which audio input channel pair carries the deck's
 * timecode, which timecode, 33 or 45. Persisted; applied to the engine on start and on
 * change. The decoding itself runs in the audio worklet (xwax in WASM), only for decks
 * with vinylcontrol_enabled on.
 */

import type { Engine } from '@dj/audio-engine';

export interface VinylDeckConfig {
  deviceId: string | null;
  /** first input channel, 0-based (0 = 1/2, 2 = 3/4, ...) */
  firstChannel: number;
  timecode: string;
  /** 1 = 33 1/3 RPM, 1.35 = 45 */
  speed: number;
}

export const VINYL_TIMECODES: Array<{ id: string; label: string }> = [
  { id: 'serato_2a', label: 'Serato CV02 (side A)' },
  { id: 'serato_2b', label: 'Serato CV02 (side B)' },
  { id: 'serato_cd', label: 'Serato CD' },
  { id: 'traktor_a', label: 'Traktor Scratch MK2 (side A)' },
  { id: 'traktor_b', label: 'Traktor Scratch MK2 (side B)' },
  { id: 'mixvibes_v2', label: 'MixVibes DVS V2' },
  { id: 'mixvibes_7inch', label: 'MixVibes 7"' },
  { id: 'pioneer_a', label: 'Pioneer rekordbox DVS (side A)' },
  { id: 'pioneer_b', label: 'Pioneer rekordbox DVS (side B)' },
];

const KEY = 'dj-vinyl';
const DEFAULT: VinylDeckConfig = { deviceId: null, firstChannel: 0, timecode: 'serato_2a', speed: 1 };

export function loadVinylConfig(numDecks: number): VinylDeckConfig[] {
  let saved: Partial<VinylDeckConfig>[] = [];
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? '[]') as Partial<VinylDeckConfig>[];
  } catch {
    /* ignore */
  }
  return Array.from({ length: numDecks }, (_, d) => ({ ...DEFAULT, firstChannel: d * 2, ...(saved[d] ?? {}) }));
}

export class VinylService {
  config: VinylDeckConfig[];
  constructor(
    private readonly engine: Engine,
    numDecks: number,
  ) {
    this.config = loadVinylConfig(numDecks);
  }

  /** Push every deck's config to the engine (call once the engine has started). */
  async applyAll(): Promise<void> {
    for (let d = 0; d < this.config.length; d++) await this.apply(d);
  }

  async apply(d: number): Promise<void> {
    const c = this.config[d]!;
    this.engine.setVinylConfig(d, c.timecode, c.speed);
    try {
      await this.engine.setVinylInputDevice(d, c.deviceId, c.firstChannel);
    } catch (e) {
      console.warn(`[vinyl] deck ${d + 1} input unavailable`, e);
    }
  }

  async set(d: number, patch: Partial<VinylDeckConfig>): Promise<void> {
    this.config[d] = { ...this.config[d]!, ...patch };
    try {
      localStorage.setItem(KEY, JSON.stringify(this.config));
    } catch {
      /* ignore */
    }
    await this.apply(d);
  }
}
