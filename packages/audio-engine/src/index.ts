/**
 * @dj/audio-engine — the real-time audio engine (renderer-side API).
 *
 * The worklet itself is at ./engine.worklet.ts and is loaded by URL via the app's
 * bundler (it must run in the AudioWorkletGlobalScope, not imported here).
 */

export { Engine, type EngineOptions } from './engine.js';
export { DeckPlayback, type DeckTrack } from './deck-playback.js';
export { createMixBuses, headMixGains, type BusNodes, type BusType } from './mix-buses.js';
export { AudioOutputRouter, type OutputDevice } from './audio-output.js';
export { RubberBandScaler } from './rubberband-scaler.js';
export type { Scaler, SourcePull } from './scaler.js';
export { CueControl } from './controls/cue-control.js';
export { LoopControl } from './controls/loop-control.js';
export { RateControl } from './controls/rate-control.js';
export { EffectUnitControl } from './effects/effect-unit-control.js';
export {
  SyncEngine,
  shortestBeatError,
  type SyncMode,
  type SyncDeck,
  type DeckSyncState,
} from './sync/sync-engine.js';
export { SmartFader, type SmartFaderDeps } from './sync/smart-fader.js';
export { SyncController, externalAlignedFrame, type SyncDeps, type ExternalClock } from './sync/sync-controller.js';
export {
  makeGrid,
  framesPerBeat,
  beatDistance,
  nearestBeatFrame,
  alignedFrame,
  beatIndexAt,
  frameOfBeat,
  type Grid,
} from './sync/beatgrid.js';
export { sliderFromRateRatio } from './rate.js';
export { EffectUnit } from './effects/effect-unit.js';
export { BUILTIN_EFFECTS, getEffect } from './effects/builtin-effects.js';
export { EFFECT_CATALOG } from './effects/effect-unit-control.js';
export { metaknobToParam } from './effects/metaknob.js';
export {
  denormalize,
  normalize,
  type EffectManifest,
  type EffectParamManifest,
  type EffectInstance,
  type RegisteredEffect,
  type LinkType,
} from './effects/effect-types.js';
export { calculateSpeed, rateRatioFromSlider } from './rate.js';
export { VuMeter } from './vu-meter.js';
export {
  getXfadeGains,
  crossfaderGainForChannel,
  counterpartDeck,
  orientationFromValue,
  type Orientation,
} from './crossfader.js';
export { createDeckGraph, eqKnobToDb, EQ_LOW_HZ, EQ_HIGH_HZ, type DeckGraphNodes, type EqType } from './deck-graph.js';
export { type DecodedTrack, packPlanarToSab } from './decoded-track.js';
export type {
  DeckControlIndices,
  EngineMessage,
  EngineInitMessage,
  LoadTrackMessage,
  WorkletMessage,
} from './protocol.js';
export { InputManager, duckGain, rms, DUCK_THRESHOLD, type InputDevice } from './inputs.js';
export { SamplerBank, samplerTempoRate } from './samplers.js';
export { isVariableTempo, beatsFromDownbeats, nearestBeat, beatLengthAt, advanceBeats } from './sync/beatmap.js';
