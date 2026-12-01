/**
 * Music-video sync for displays: where the on-air deck's video should be, and how to get
 * a <video> element there without visible jumps. Pure (unit-tested); display.ts applies it.
 */

import type { DeckMeta } from './contract.js';

/** The video time (s) matching the deck's audio at epoch time `nowEpochMs`. */
export function videoTargetSec(deck: DeckMeta, frameEpochMs: number, nowEpochMs: number): number {
  const rate = deck.playing ? (deck.rate ?? 1) : 0;
  return Math.max(0, (deck.positionSec ?? 0) + ((nowEpochMs - frameEpochMs) / 1000) * rate);
}

/**
 * How to move the video toward `targetSec`: hard seek past 150 ms (load, cue jump, loop),
 * otherwise follow the deck's rate with a gentle trim (video has no sound, so a few %
 * of speed change is invisible, and seeking every tick would stutter).
 */
export function videoSyncStep(currentSec: number, targetSec: number, rate: number): { seekTo?: number; playbackRate: number; paused: boolean } {
  const paused = Math.abs(rate) < 0.01;
  const drift = currentSec - targetSec;
  if (Math.abs(drift) > 0.15) return { seekTo: targetSec, playbackRate: Math.max(0.0625, Math.abs(rate) || 1), paused };
  const trim = Math.max(-0.05, Math.min(0.05, -drift * 0.5));
  // browsers cannot play video backwards; a scratch back is caught by the hard seek
  return { playbackRate: Math.max(0.0625, Math.min(16, Math.abs(rate) * (1 + trim))), paused };
}
