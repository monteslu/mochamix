/**
 * The message protocol between the main thread (renderer) and the engine
 * AudioWorklet. Heavy/real-time data (control values, samples) travels via
 * SharedArrayBuffer; this protocol carries setup and track-load events.
 *
 * Rule (04-audio-engine.md §7): the real-time path never allocates. Track
 * decoding happens off-thread; the decoded sample SAB is handed to the worklet
 * here, and the worklet just swaps a pointer.
 */

import type { SabLayout } from '@dj/control-bus';

/** Per-deck control indices the worklet reads from the control SAB each block. */
export interface DeckControlIndices {
  play: number;
  playPosition: number;
  fileBpm: number;
  firstBeatFrame: number;
  smartActive: number;
  syncEnabled: number;
  syncRequest: number;
  rate: number;
  rateTemp: number;
  rateRange: number;
  rateDirection: number;
  rateRatio: number;
  positionStamp?: number;
  /** effective BPM (file_bpm x tempo ratio), published for mappings/sync/clock */
  bpm?: number;
  rateRatioOverride: number;
  scratching: number;
  slipEnabled: number;
  reverse: number;
  reverseRoll: number;
  scratchRate: number;
  vcEnabled?: number;
  vcMode?: number;
  vcStatus?: number;
  vcRate?: number;
  quantize: number;
  platterReleaseMode: number;
  keylock: number;
  pregain: number;
  volume: number;
  trackLoaded: number;
  trackSamples: number;
  duration: number;
  vuMeter: number;
  vuMeterL: number;
  vuMeterR: number;
  peakIndicator: number;
  playIndicator: number;
  trackSampleRate: number;
  /** Per-stem gains for stem decks (drums, bass, other, vocals). */
  stemGain0: number;
  stemGain1: number;
  stemGain2: number;
  stemGain3: number;
  /** Key shift in semitones (deck + per stem) and formant preservation flag. */
  pitch: number;
  stemPitch0: number;
  stemPitch1: number;
  stemPitch2: number;
  stemPitch3: number;
  formantPreserve: number;
  /** Stem FX send stem (-1 none, 0..3). */
  stemFxStem: number;
}

/** Static engine configuration sent once at init. */
export interface EngineInitMessage {
  type: 'init';
  /** The control-bus SAB buffer (worklet wraps it for atomic reads). */
  controlBuffer: SharedArrayBuffer;
  /** Capacity of the control SAB (control count). */
  controlCapacity: number;
  /** Number of decks. */
  numDecks: number;
  /** Per-deck control index maps, in deck order (deck 1 at [0]). */
  deckIndices: DeckControlIndices[];
  /** The engine sample rate (AudioContext.sampleRate). */
  sampleRate: number;
}

/**
 * A decoded track handed to a deck. The sample data lives in a SharedArrayBuffer
 * as planar Float32 (one channel after another). The worklet keeps the SAB and
 * indexes it directly — no copy, no per-block allocation.
 */
export interface LoadTrackMessage {
  type: 'loadTrack';
  deck: number; // 0-based
  /** Planar Float32 sample data: [ch0 frames..., ch1 frames...]. */
  sampleBuffer: SharedArrayBuffer;
  channels: number;
  frames: number;
  /** The track's own sample rate (may differ from the engine's). */
  trackSampleRate: number;
}

/** One stem's planar Float32 data (drums/bass/other/vocals). */
export interface StemSource {
  sampleBuffer: SharedArrayBuffer;
  channels: number;
  frames: number;
}

/** Load 4 stems onto a deck as a stem deck (independently mixable). */
export interface LoadStemsMessage {
  type: 'loadStems';
  deck: number;
  /** drums, bass, other, vocals — in NI-Stems order. */
  stems: StemSource[];
  trackSampleRate: number;
}

/** Eject the track from a deck. */
export interface EjectMessage {
  type: 'eject';
  deck: number;
}

/** Request a seek to an absolute frame (the central seek queue, M1 version). */
export interface SeekMessage {
  type: 'seek';
  snap?: boolean;
  deck: number;
  frame: number;
}

/** Vinyl control setup for a deck: the timecode and record speed (1 = 33, 1.35 = 45). */
export interface DvsConfigMessage {
  type: 'dvsConfig';
  deck: number;
  timecode: string;
  speed: number;
}

/** Move a deck by `delta` frames from wherever it is when the message lands (phase trims). */
export interface SeekByMessage {
  type: 'seekBy';
  deck: number;
  delta: number;
}

/** Set/clear/move the loop region for a deck (frames; -1 to clear). */
export interface SetLoopMessage {
  type: 'setLoop';
  deck: number;
  start: number;
  end: number;
  enabled: boolean;
}

/** Enable/disable the current loop without changing its bounds. */
export interface LoopEnableMessage {
  type: 'loopEnable';
  deck: number;
  enabled: boolean;
}

export type EngineMessage =
  | EngineInitMessage
  | LoadTrackMessage
  | LoadStemsMessage
  | {type:"progressive", deck:number, buffer:SharedArrayBuffer,rate:number}
  | EjectMessage
  | SeekMessage
  | SeekByMessage
  | DvsConfigMessage
  | SetLoopMessage
  | LoopEnableMessage;

/** Messages the worklet posts back to the main thread (rare; mostly diagnostics). */
export interface WorkletReadyMessage {
  type: 'ready';
}
export interface WorkletTrackEndedMessage {
  type: 'trackEnded';
  deck: number;
}
export type WorkletMessage = WorkletReadyMessage | WorkletTrackEndedMessage;

/** Re-export for worklet code that wraps the control SAB. */
export type { SabLayout };
