/**
 * The decoded audio currently on each deck (mix channels and, for a stem deck, the 4
 * stems), kept by reference so features like "grab 4 bars of the vocal into a sampler"
 * can slice it without decoding again. Set by the track loader.
 */
export interface DeckAudio {
  sampleRate: number;
  frames: number;
  /** The full mix, planar channels. */
  mix: Float32Array[];
  /** NI-Stems order: drums, bass, other, vocals (planar channels each), or null. */
  stems: Float32Array[][] | null;
  sections?: {at:number;label:string}[];
  title: string;
}

const decks: Array<DeckAudio | null> = [null, null, null, null];

export function setDeckAudio(d: number, a: DeckAudio | null): void {
  decks[d] = a;
}
export function getDeckAudio(d: number): DeckAudio | null {
  return decks[d] ?? null;
}

/** Copy [start, start+len) frames of planar channels (clamped to the source). Pure. */
export function sliceChannels(ch: readonly Float32Array[], start: number, len: number): Float32Array[] {
  const s = Math.max(0, Math.floor(start));
  return ch.map((c) => c.slice(s, Math.min(c.length, s + Math.max(0, Math.floor(len)))));
}
