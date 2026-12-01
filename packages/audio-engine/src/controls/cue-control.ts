/**
 * CueControl — main cue + hotcues for one deck (Mixxx CueControl analog,
 * 04-audio-engine.md §5). In our architecture the EngineControl stack lives on
 * the main thread as bus subscribers: cue points are control values; activating a
 * cue is a seek (an engine message). Sample-accurate position lives in the worklet;
 * cues only ever ask it to seek, so they don't need to run per-block.
 *
 * Behaviors:
 *   - cue_set: set main cue to the current play position
 *   - cue_gotoandstop: stop + seek to the main cue
 *   - hotcue_N_set: set hotcue N to the current position (enabled=1)
 *   - hotcue_N_activate: seek to hotcue N (if set)
 *   - hotcue_N_clear: clear hotcue N
 */

import {
  DeckKeys,
  hotcueActivateKey,
  hotcueClearKey,
  hotcueEnabledKey,
  hotcuePositionKey,
  hotcueSetKey,
  hotcueColorKey,
  hotcueTypeKey,
  hotcueEndPositionKey,
  hotcueSetLoopKey,
  hotcueDefaultColor,
  HOTCUE_TYPE_CUE,
  HOTCUE_TYPE_LOOP,
  HOTCUE_TYPE_NONE,
  MarkerKeys,
  MAX_HOTCUES,
  type ControlBus,
  type Group,
} from '@dj/control-bus';

export interface CueControlDeps {
  bus: ControlBus;
  group: Group;
  /** Current play position in source frames. */
  positionFrames: () => number;
  /** Seek the deck to an absolute source frame. */
  seekFrames: (frame: number) => void;
  /** Stop the deck (set play=0). */
  stop: () => void;
  /** Start the deck (set play=1). Needed for cue_default preview-while-held. */
  play?: () => void;
  /** Whether the deck is currently playing. Needed for cue_default. */
  isPlaying?: () => boolean;
  /** Whether the platter/jog is being scratched (then a cue press SETS, not jumps). */
  isScratching?: () => boolean;
  /** Snap a frame to the beat grid when quantize is on (identity otherwise). */
  quantize?: (frame: number) => number;
  /** Set + enable/disable a loop region (saved-loop hotcues). */
  setLoop?: (start: number, end: number, enabled: boolean) => void;
  /** Frames per beat at the track's file BPM (for a setloop with no active loop). */
  framesPerBeat?: () => number;
}

export class CueControl {
  private readonly offs: Array<() => void> = [];
  /** True while cue_default is previewing (deck plays while the cue button is held). */
  private previewing = false;

  constructor(private readonly deps: CueControlDeps) {
    const { bus, group } = deps;

    // Main cue.
    this.on(DeckKeys.cueSet, () => {
      this.setMainCue();
    });
    this.on(DeckKeys.cueGotoAndStop, () => {
      const cue = bus.get(group, DeckKeys.cuePoint);
      if (cue >= 0) {
        deps.stop();
        deps.seekFrames(cue);
      }
    });

    // cue_gotoandplay: seek to the cue and play.
    this.on(DeckKeys.cueGotoAndPlay, () => {
      const cue = bus.get(group, DeckKeys.cuePoint);
      if (cue >= 0) {
        deps.seekFrames(cue);
        deps.play?.();
      }
    });

    // Transport-to-start variants (Mixxx): start = seek to track start; start_stop =
    // start + stop; start_play = start + play; play_stutter = restart from cue and play.
    this.on(DeckKeys.start, () => deps.seekFrames(0));
    this.on(DeckKeys.startStop, () => {
      deps.stop();
      deps.seekFrames(0);
    });
    this.on(DeckKeys.startPlay, () => {
      deps.seekFrames(0);
      deps.play?.();
    });
    this.on(DeckKeys.playStutter, () => {
      const cue = bus.get(group, DeckKeys.cuePoint);
      deps.seekFrames(cue >= 0 ? cue : 0);
      deps.play?.();
    });

    // cue_preview: play from the cue while held; on release stop + return to cue.
    this.offs.push(
      bus.connect(group, DeckKeys.cuePreview, (v) => {
        const cue = bus.get(group, DeckKeys.cuePoint);
        if (cue < 0) return;
        if (v > 0.5) {
          this.previewing = true;
          deps.seekFrames(cue);
          deps.play?.();
        } else if (this.previewing) {
          this.previewing = false;
          deps.stop();
          deps.seekFrames(cue);
        }
      }),
    );

    // cue_default — the combined CDJ/Pioneer cue button real controllers send (the
    // DJ2GO2 CueButton drives this). Faithful port of Mixxx CueControl::cueCDJ:
    //   press while freely playing      → stop + seek to cue
    //   press while paused AT the cue   → play (preview while held)
    //   press while paused NOT at cue   → set cue here (and seek to it if quantized)
    //   release after a cue-preview     → stop + seek back to cue
    // This is press-AND-release (not momentary), so it's wired raw, not via this.on().
    this.offs.push(
      bus.connect(group, DeckKeys.cueDefault, (v) => {
        const cue = bus.get(group, DeckKeys.cuePoint);
        const playing = (deps.isPlaying?.() ?? bus.get(group, DeckKeys.play) > 0.5);
        const scratching = deps.isScratching?.() ?? false;
        const atCue = cue >= 0 && Math.abs(deps.positionFrames() - cue) < 1;
        if (v > 0.5) {
          if (cue < 0) {
            // No cue set yet → pressing sets one (also covers "paused not at cue").
            this.setMainCue();
            return;
          }
          if (playing && !scratching) {
            // Freely playing → jump to cue and stop (CDJ behavior).
            deps.stop();
            deps.seekFrames(cue);
          } else if (!playing && atCue) {
            // Paused exactly at the cue → preview: play while held.
            this.previewing = true;
            deps.play?.();
          } else {
            // Paused away from the cue (or scratching) → set a new cue here.
            this.setMainCue();
            if (bus.get(group, DeckKeys.quantize) > 0.5) {
              const nc = bus.get(group, DeckKeys.cuePoint);
              if (nc >= 0) deps.seekFrames(nc);
            }
          }
        } else {
          // Release: if we were previewing from the cue, stop + return to the cue.
          if (this.previewing) {
            this.previewing = false;
            deps.stop();
            if (cue >= 0) deps.seekFrames(cue);
          }
        }
      }),
    );

    // Hotcues (cue points and Mixxx 2.5 saved loops).
    for (let n = 1; n <= MAX_HOTCUES; n++) {
      const posKey = hotcuePositionKey(n);
      const enKey = hotcueEnabledKey(n);
      const colorKey = hotcueColorKey(n);
      const typeKey = hotcueTypeKey(n);
      const endKey = hotcueEndPositionKey(n);
      const store = (pos: number, type: number, end: number) => {
        bus.set(group, posKey, pos);
        bus.set(group, typeKey, type);
        bus.set(group, endKey, end);
        if (!bus.get(group, colorKey)) bus.set(group, colorKey, hotcueDefaultColor(n));
        bus.set(group, enKey, 1);
      };
      this.on(hotcueSetKey(n), () => {
        store(this.snap(deps.positionFrames()), HOTCUE_TYPE_CUE, -1);
      });
      this.on(hotcueSetLoopKey(n), () => {
        // Save the active loop; with no loop, save a beatloop_size loop from here.
        const ls = bus.get(group, DeckKeys.loopStartPosition);
        const le = bus.get(group, DeckKeys.loopEndPosition);
        if (ls >= 0 && le > ls) {
          store(ls, HOTCUE_TYPE_LOOP, le);
          return;
        }
        const fpb = deps.framesPerBeat?.() ?? 0;
        if (fpb <= 0) return;
        const start = this.snap(deps.positionFrames());
        const beats = bus.get(group, DeckKeys.beatloopSize) || 4;
        store(start, HOTCUE_TYPE_LOOP, start + fpb * beats);
      });
      this.on(hotcueActivateKey(n), () => {
        const pos = bus.get(group, posKey);
        if (pos < 0) return;
        const end = bus.get(group, endKey);
        if (bus.get(group, typeKey) === HOTCUE_TYPE_LOOP && end > pos && deps.setLoop) {
          // Saved loop: jump to its start and engage it (Mixxx: activate = loop on).
          deps.setLoop(pos, end, true);
        }
        deps.seekFrames(pos);
      });
      this.on(hotcueClearKey(n), () => {
        bus.set(group, posKey, -1);
        bus.set(group, enKey, 0);
        bus.set(group, typeKey, HOTCUE_TYPE_NONE);
        bus.set(group, endKey, -1);
        bus.set(group, colorKey, 0);
      });
    }

    // Intro/outro markers: set (snapped) / clear / activate (jump).
    const markers: Array<[string, string, string, string]> = [
      [MarkerKeys.introStartPosition, MarkerKeys.introStartSet, MarkerKeys.introStartClear, MarkerKeys.introStartActivate],
      [MarkerKeys.introEndPosition, MarkerKeys.introEndSet, MarkerKeys.introEndClear, MarkerKeys.introEndActivate],
      [MarkerKeys.outroStartPosition, MarkerKeys.outroStartSet, MarkerKeys.outroStartClear, MarkerKeys.outroStartActivate],
      [MarkerKeys.outroEndPosition, MarkerKeys.outroEndSet, MarkerKeys.outroEndClear, MarkerKeys.outroEndActivate],
    ];
    for (const [pos, set, clear, activate] of markers) {
      this.on(set, () => bus.set(group, pos, this.snap(deps.positionFrames())));
      this.on(clear, () => bus.set(group, pos, -1));
      this.on(activate, () => {
        const p = bus.get(group, pos);
        if (p >= 0) deps.seekFrames(p);
      });
    }
  }

  /** Reset every per-track cue (hotcues, saved loops, markers, main cue) for a new load. */
  static resetForLoad(bus: ControlBus, group: Group): void {
    for (let n = 1; n <= MAX_HOTCUES; n++) {
      bus.set(group, hotcuePositionKey(n), -1);
      bus.set(group, hotcueEnabledKey(n), 0);
      bus.set(group, hotcueTypeKey(n), HOTCUE_TYPE_NONE);
      bus.set(group, hotcueEndPositionKey(n), -1);
      bus.set(group, hotcueColorKey(n), 0);
    }
    for (const k of [
      MarkerKeys.introStartPosition,
      MarkerKeys.introEndPosition,
      MarkerKeys.outroStartPosition,
      MarkerKeys.outroEndPosition,
    ]) {
      bus.set(group, k, -1);
    }
    bus.set(group, DeckKeys.cuePoint, 0);
  }

  /** Set the main cue point to the current (snapped) play position. */
  private setMainCue(): void {
    this.deps.bus.set(
      this.deps.group,
      DeckKeys.cuePoint,
      this.snap(this.deps.positionFrames()),
    );
  }

  /** Snap to grid when quantize is on; identity otherwise. */
  private snap(frame: number): number {
    return this.deps.quantize ? this.deps.quantize(frame) : frame;
  }

  /** Momentary-trigger subscribe: fire on >0.5, then reset to 0 so it re-fires. */
  private on(key: string, fn: () => void): void {
    this.offs.push(
      this.deps.bus.connect(this.deps.group, key, (v) => {
        if (v > 0.5) {
          fn();
          this.deps.bus.set(this.deps.group, key, 0);
        }
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) {
      off();
    }
    this.offs.length = 0;
  }
}
