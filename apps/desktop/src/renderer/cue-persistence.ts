/**
 * Cue persistence: the per-track main cue, hotcues (with color + label), saved loops and
 * intro/outro markers survive a reload. On load the stored cues are applied to the deck's
 * bus controls; afterwards any change to those controls is debounced back to the library
 * DB. The bus is the source of truth while a track is loaded (controllers, pads and the
 * MCP server all edit cues through it), so persistence just watches it.
 *
 * Load ordering matters: the engine's load resets every cue control, which would look
 * like "the user cleared everything" to the watcher. beginLoad() therefore flushes any
 * pending save for the OUTGOING track and detaches the deck before the engine resets it;
 * restore() re-attaches it to the new track id after the stored cues are applied.
 */

import {
  deck as deckGroup,
  DeckKeys,
  MarkerKeys,
  MAX_HOTCUES,
  hotcuePositionKey,
  hotcueEnabledKey,
  hotcueColorKey,
  hotcueTypeKey,
  hotcueEndPositionKey,
  HOTCUE_TYPE_CUE,
  HOTCUE_TYPE_LOOP,
  type ControlBus,
  type Group,
} from '@dj/control-bus';
import type { StoredCue } from '../shared/ipc.js';
import { getDeckTrack, setDeckTrack } from './deck-state.js';

/** Mixxx CueType values (match @dj/db CueType). */
export const CUE_TYPE = { hotcue: 1, main: 2, loop: 4, intro: 6, outro: 7 } as const;

const SAVE_DEBOUNCE_MS = 400;

/** Snapshot every persistable cue on a deck's bus into stored rows. Pure. */
export function cuesFromBus(bus: ControlBus, group: Group, labels: ReadonlyArray<string | null>): StoredCue[] {
  const out: StoredCue[] = [];
  const main = bus.get(group, DeckKeys.cuePoint);
  if (main > 0) {
    out.push({ type: CUE_TYPE.main, position: main, length: 0, hotcue: -1, label: null, color: null });
  }
  for (let n = 1; n <= MAX_HOTCUES; n++) {
    const pos = bus.get(group, hotcuePositionKey(n));
    if (pos < 0 || bus.get(group, hotcueEnabledKey(n)) < 0.5) continue;
    const isLoop = bus.get(group, hotcueTypeKey(n)) === HOTCUE_TYPE_LOOP;
    const end = bus.get(group, hotcueEndPositionKey(n));
    out.push({
      type: isLoop ? CUE_TYPE.loop : CUE_TYPE.hotcue,
      position: pos,
      length: isLoop && end > pos ? end - pos : 0,
      hotcue: n - 1,
      label: labels[n - 1] ?? null,
      color: bus.get(group, hotcueColorKey(n)) || null,
    });
  }
  const marker = (type: number, startKey: string, endKey: string) => {
    const s = bus.get(group, startKey);
    const e = bus.get(group, endKey);
    if (s < 0 && e < 0) return;
    out.push({
      type,
      position: s,
      length: e >= 0 ? e - Math.max(s, 0) : 0,
      hotcue: -1,
      label: null,
      color: null,
    });
  };
  marker(CUE_TYPE.intro, MarkerKeys.introStartPosition, MarkerKeys.introEndPosition);
  marker(CUE_TYPE.outro, MarkerKeys.outroStartPosition, MarkerKeys.outroEndPosition);
  return out;
}

/** Apply stored rows onto a deck's (already reset) bus. Returns the hotcue labels. Pure. */
export function applyCuesToBus(bus: ControlBus, group: Group, cues: readonly StoredCue[]): Array<string | null> {
  const labels: Array<string | null> = new Array(MAX_HOTCUES).fill(null);
  for (const c of cues) {
    if (c.type === CUE_TYPE.main) {
      bus.set(group, DeckKeys.cuePoint, c.position);
    } else if ((c.type === CUE_TYPE.hotcue || c.type === CUE_TYPE.loop) && c.hotcue >= 0 && c.hotcue < MAX_HOTCUES) {
      const n = c.hotcue + 1;
      const isLoop = c.type === CUE_TYPE.loop && c.length > 0;
      bus.set(group, hotcuePositionKey(n), c.position);
      bus.set(group, hotcueTypeKey(n), isLoop ? HOTCUE_TYPE_LOOP : HOTCUE_TYPE_CUE);
      bus.set(group, hotcueEndPositionKey(n), isLoop ? c.position + c.length : -1);
      if (c.color) bus.set(group, hotcueColorKey(n), c.color);
      bus.set(group, hotcueEnabledKey(n), 1);
      labels[c.hotcue] = c.label;
    } else if (c.type === CUE_TYPE.intro || c.type === CUE_TYPE.outro) {
      const [sk, ek] =
        c.type === CUE_TYPE.intro
          ? [MarkerKeys.introStartPosition, MarkerKeys.introEndPosition]
          : [MarkerKeys.outroStartPosition, MarkerKeys.outroEndPosition];
      bus.set(group, sk, c.position);
      bus.set(group, ek, c.length > 0 ? Math.max(c.position, 0) + c.length : -1);
    }
  }
  return labels;
}

/** Every bus key whose change should trigger a save. */
function watchedKeys(): string[] {
  const keys: string[] = [
    DeckKeys.cuePoint,
    MarkerKeys.introStartPosition,
    MarkerKeys.introEndPosition,
    MarkerKeys.outroStartPosition,
    MarkerKeys.outroEndPosition,
  ];
  for (let n = 1; n <= MAX_HOTCUES; n++) {
    keys.push(hotcuePositionKey(n), hotcueColorKey(n), hotcueTypeKey(n), hotcueEndPositionKey(n));
  }
  return keys;
}

interface DeckSlot {
  generation: number;
  libraryId: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** True while restore() writes to the bus (those writes are not user edits). */
  applying: boolean;
}

export interface CueStorage {
  get(id: number): Promise<StoredCue[]>;
  set(id: number, cues: StoredCue[]): Promise<void>;
}

export class CuePersistence {
  private readonly slots: DeckSlot[];
  private readonly offs: Array<() => void> = [];

  constructor(
    private readonly bus: ControlBus,
    numDecks: number,
    private readonly storage: CueStorage,
  ) {
    this.slots = Array.from({ length: numDecks }, () => ({ generation: 0, libraryId: null, timer: null, applying: false }));
    const keys = watchedKeys();
    for (let d = 0; d < numDecks; d++) {
      const g = deckGroup(d + 1);
      for (const k of keys) this.offs.push(bus.connect(g, k, () => this.changed(d)));
    }
  }

  /** Call BEFORE the engine loads a new track on the deck: flush + detach. */
  beginLoad(deckIndex: number): void {
    this.flush(deckIndex);
    const s = this.slots[deckIndex];
    if (s) {
      s.generation++;
      s.libraryId = null;
    }
  }

  /** Call AFTER the engine load: apply the track's stored cues, then watch it. `sound`
   *  (first/last audible frame) auto-places intro start / outro end when not stored. */
  async restore(deckIndex: number, libraryId: number | null, sound?: { first: number; last: number }): Promise<void> {
    const s = this.slots[deckIndex];
    if (!s) return;
    const generation = s.generation;
    const labels: Array<string | null> = new Array(MAX_HOTCUES).fill(null);
    if (libraryId != null) {
      let cues: StoredCue[] = [];
      try {
        cues = await this.storage.get(libraryId);
      } catch (e) {
        console.warn('[cues] load failed', e);
      }
      if (generation !== s.generation) return; // A newer track replaced this one during IPC.
      s.applying = true;
      try {
        labels.splice(0, labels.length, ...applyCuesToBus(this.bus, deckGroup(deckIndex + 1), cues));
      } finally {
        s.applying = false;
      }
    }
    if (sound) {
      const g = deckGroup(deckIndex + 1);
      s.applying = true;
      try {
        if (this.bus.get(g, MarkerKeys.introStartPosition) < 0 && sound.first >= 0)
          this.bus.set(g, MarkerKeys.introStartPosition, sound.first);
        if (this.bus.get(g, MarkerKeys.outroEndPosition) < 0 && sound.last > sound.first)
          this.bus.set(g, MarkerKeys.outroEndPosition, sound.last);
      } finally {
        s.applying = false;
      }
    }
    setDeckTrack(deckIndex, { hotcueLabels: labels });
    s.libraryId = libraryId;
  }

  /** Rename a hotcue (labels live off-bus) and persist. */
  setLabel(deckIndex: number, hotcueIndex: number, label: string | null): void {
    const labels = [...getDeckTrack(deckIndex).hotcueLabels];
    labels[hotcueIndex] = label && label.trim() ? label.trim() : null;
    setDeckTrack(deckIndex, { hotcueLabels: labels });
    this.changed(deckIndex);
  }

  /** Persist a deck now (pending debounce fires immediately). */
  flush(deckIndex: number): void {
    const s = this.slots[deckIndex];
    if (!s?.timer) return;
    clearTimeout(s.timer);
    s.timer = null;
    this.save(deckIndex);
  }

  private changed(deckIndex: number): void {
    const s = this.slots[deckIndex];
    if (!s || s.applying || s.libraryId == null) return;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      s.timer = null;
      this.save(deckIndex);
    }, SAVE_DEBOUNCE_MS);
  }

  private save(deckIndex: number): void {
    const s = this.slots[deckIndex];
    if (!s || s.libraryId == null) return;
    const cues = cuesFromBus(this.bus, deckGroup(deckIndex + 1), getDeckTrack(deckIndex).hotcueLabels);
    void this.storage.set(s.libraryId, cues).catch((e) => console.warn('[cues] save failed', e));
  }

  dispose(): void {
    for (let d = 0; d < this.slots.length; d++) this.flush(d);
    for (const off of this.offs) off();
    this.offs.length = 0;
  }
}

let instance: CuePersistence | null = null;
export function initCuePersistence(bus: ControlBus, numDecks: number, storage: CueStorage): CuePersistence {
  instance?.dispose();
  instance = new CuePersistence(bus, numDecks, storage);
  // Quitting (or reloading) right after a cue edit must not lose it: flush the debounce.
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      for (let d = 0; d < numDecks; d++) instance?.flush(d);
    });
  }
  return instance;
}
export function cuePersistence(): CuePersistence | null {
  return instance;
}

/** -60 dBFS: Mixxx's silence threshold for auto intro start / outro end. */
const SILENCE = 0.001;

/** First and last frame whose level exceeds -60 dBFS on any channel (-1 if silent). */
export function soundBounds(channels: readonly Float32Array[], frames: number): { first: number; last: number } {
  let first = -1;
  let last = -1;
  outer: for (let i = 0; i < frames; i++) {
    for (const c of channels) {
      const v = c[i]!;
      if (v > SILENCE || v < -SILENCE) {
        first = i;
        break outer;
      }
    }
  }
  if (first < 0) return { first: -1, last: -1 };
  outer2: for (let i = frames - 1; i >= first; i--) {
    for (const c of channels) {
      const v = c[i]!;
      if (v > SILENCE || v < -SILENCE) {
        last = i;
        break outer2;
      }
    }
  }
  return { first, last };
}
