import { describe, it, expect, beforeEach } from 'vitest';
import {
  ControlBus,
  standardControls,
  deck as deckGroup,
  DeckKeys,
  hotcueSetKey,
  hotcueSetLoopKey,
  hotcueActivateKey,
  hotcueClearKey,
  hotcueColorKey,
  hotcueTypeKey,
  hotcueEndPositionKey,
  hotcuePositionKey,
  hotcueEnabledKey,
  hotcueDefaultColor,
  HOTCUE_TYPE_CUE,
  HOTCUE_TYPE_LOOP,
  HOTCUE_TYPE_NONE,
  MarkerKeys,
} from '@dj/control-bus';
import { CueControl } from './cue-control.js';

// Regression: "CUE buttons aren't doing anything." The button sets cue_set /
// cue_gotoandstop on the bus; CueControl must act on them. cue_gotoandstop did
// nothing when cue_point was -1 (unset) — fixed by defaulting cue_point to the
// track start on load (engine), so here we set it explicitly.

function setup() {
  const bus = new ControlBus();
  for (const c of standardControls(2)) bus.define(c);
  const g = deckGroup(1);
  let position = 50000;
  let stopped = false;
  const seeks: number[] = [];
  const ctl = new CueControl({
    bus,
    group: g,
    positionFrames: () => position,
    seekFrames: (f) => {
      seeks.push(f);
      position = f;
    },
    stop: () => {
      stopped = true;
      bus.set(g, DeckKeys.play, 0);
    },
    play: () => bus.set(g, DeckKeys.play, 1),
    isPlaying: () => bus.get(g, DeckKeys.play) > 0.5,
    isScratching: () => bus.get(g, DeckKeys.scratching) > 0.5,
  });
  const setPos = (f: number) => {
    position = f;
  };
  return { bus, g, ctl, seeks, getPos: () => position, setPos, wasStopped: () => stopped };
}

describe('CueControl', () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });

  it('cue_set sets the cue point to the current position', () => {
    s.bus.set(s.g, DeckKeys.cueSet, 1);
    expect(s.bus.get(s.g, DeckKeys.cuePoint)).toBe(50000);
    // the trigger self-resets so it can fire again
    expect(s.bus.get(s.g, DeckKeys.cueSet)).toBe(0);
  });

  it('cue_gotoandstop seeks to the cue point + stops (the button that did nothing)', () => {
    s.bus.set(s.g, DeckKeys.cuePoint, 12345); // e.g. set on load / by the user
    s.bus.set(s.g, DeckKeys.cueGotoAndStop, 1);
    expect(s.seeks).toContain(12345);
    expect(s.wasStopped()).toBe(true);
    expect(s.getPos()).toBe(12345);
  });

  it('cue_gotoandstop with the default track-start cue (0) jumps to the start', () => {
    s.bus.set(s.g, DeckKeys.cuePoint, 0); // engine sets this on load
    s.bus.set(s.g, DeckKeys.cueGotoAndStop, 1);
    expect(s.seeks).toContain(0);
    expect(s.getPos()).toBe(0);
  });

  it('does nothing when there is genuinely no cue (cue_point < 0)', () => {
    s.bus.set(s.g, DeckKeys.cuePoint, -1);
    s.bus.set(s.g, DeckKeys.cueGotoAndStop, 1);
    expect(s.seeks).toHaveLength(0);
  });

  it('a second cue_set re-fires (trigger self-reset)', () => {
    s.bus.set(s.g, DeckKeys.cueSet, 1);
    // move + set again
    s.seeks.length = 0;
    s.bus.set(s.g, DeckKeys.cuePoint, -1); // pretend cleared
    s.bus.set(s.g, DeckKeys.cueSet, 1);
    expect(s.bus.get(s.g, DeckKeys.cuePoint)).toBe(50000);
  });

  // cue_default — the combined CDJ cue button real controllers (DJ2GO2) send.
  describe('cue_default (CDJ behavior)', () => {
    it('press while playing → stop + seek to cue', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, 1000);
      s.bus.set(s.g, DeckKeys.play, 1);
      s.bus.set(s.g, DeckKeys.cueDefault, 1);
      expect(s.wasStopped()).toBe(true);
      expect(s.seeks).toContain(1000);
    });

    it('press while paused away from cue → sets a new cue here', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, 1000); // cue elsewhere
      s.bus.set(s.g, DeckKeys.play, 0);
      s.setPos(50000); // we're at 50000, not the cue
      s.bus.set(s.g, DeckKeys.cueDefault, 1);
      expect(s.bus.get(s.g, DeckKeys.cuePoint)).toBe(50000); // cue moved here
    });

    it('press while paused AT the cue → previews (plays); release → stop + back to cue', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, 50000);
      s.setPos(50000); // sitting exactly on the cue
      s.bus.set(s.g, DeckKeys.play, 0);
      // press → play preview
      s.bus.set(s.g, DeckKeys.cueDefault, 1);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(1);
      s.setPos(60000); // playback advanced
      // release → stop + jump back to cue
      s.bus.set(s.g, DeckKeys.cueDefault, 0);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(0);
      expect(s.seeks).toContain(50000);
    });

    it('press with no cue set (cue_point < 0) → sets the cue here', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, -1);
      s.setPos(42000);
      s.bus.set(s.g, DeckKeys.cueDefault, 1);
      expect(s.bus.get(s.g, DeckKeys.cuePoint)).toBe(42000);
    });
  });

  describe('transport + cue variants', () => {
    it('cue_gotoandplay seeks to cue and plays', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, 8000);
      s.bus.set(s.g, DeckKeys.cueGotoAndPlay, 1);
      expect(s.seeks).toContain(8000);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(1);
    });

    it('start_stop goes to track start and stops', () => {
      s.bus.set(s.g, DeckKeys.play, 1);
      s.setPos(50000);
      s.bus.set(s.g, DeckKeys.startStop, 1);
      expect(s.seeks).toContain(0);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(0);
    });

    it('start_play goes to start and plays', () => {
      s.setPos(50000);
      s.bus.set(s.g, DeckKeys.startPlay, 1);
      expect(s.seeks).toContain(0);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(1);
    });

    it('play_stutter restarts from the cue and plays', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, 3000);
      s.setPos(50000);
      s.bus.set(s.g, DeckKeys.playStutter, 1);
      expect(s.seeks).toContain(3000);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(1);
    });

    it('cue_preview plays from cue while held; release stops + returns', () => {
      s.bus.set(s.g, DeckKeys.cuePoint, 7000);
      s.bus.set(s.g, DeckKeys.cuePreview, 1); // hold
      expect(s.seeks).toContain(7000);
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(1);
      s.bus.set(s.g, DeckKeys.cuePreview, 0); // release
      expect(s.bus.get(s.g, DeckKeys.play)).toBe(0);
    });
  });
});

describe('CueControl: hotcue colors, saved loops, markers', () => {
  function setupLoops() {
    const bus = new ControlBus();
    for (const c of standardControls(2)) bus.define(c);
    const g = deckGroup(1);
    let position = 48000;
    const loops: Array<[number, number, boolean]> = [];
    const seeks: number[] = [];
    new CueControl({
      bus,
      group: g,
      positionFrames: () => position,
      seekFrames: (f) => {
        seeks.push(f);
        position = f;
      },
      stop: () => {},
      setLoop: (s, e, en) => loops.push([s, e, en]),
      framesPerBeat: () => 24000, // 120 BPM @ 48k
    });
    return { bus, g, loops, seeks, setPos: (f: number) => (position = f) };
  }

  it('hotcue_N_set assigns a default slot color and type=cue', () => {
    const { bus, g } = setupLoops();
    bus.set(g, hotcueSetKey(2), 1);
    expect(bus.get(g, hotcueColorKey(2))).toBe(hotcueDefaultColor(2));
    expect(bus.get(g, hotcueTypeKey(2))).toBe(HOTCUE_TYPE_CUE);
    expect(bus.get(g, hotcueEndPositionKey(2))).toBe(-1);
  });

  it('a user color survives re-setting the hotcue', () => {
    const { bus, g } = setupLoops();
    bus.set(g, hotcueColorKey(1), 0x123456);
    bus.set(g, hotcueSetKey(1), 1);
    expect(bus.get(g, hotcueColorKey(1))).toBe(0x123456);
  });

  it('setloop saves the active loop as a saved-loop hotcue', () => {
    const { bus, g } = setupLoops();
    bus.set(g, DeckKeys.loopStartPosition, 1000);
    bus.set(g, DeckKeys.loopEndPosition, 5000);
    bus.set(g, hotcueSetLoopKey(3), 1);
    expect(bus.get(g, hotcuePositionKey(3))).toBe(1000);
    expect(bus.get(g, hotcueEndPositionKey(3))).toBe(5000);
    expect(bus.get(g, hotcueTypeKey(3))).toBe(HOTCUE_TYPE_LOOP);
  });

  it('setloop with no active loop saves a beatloop_size loop from the position', () => {
    const { bus, g } = setupLoops();
    bus.set(g, DeckKeys.beatloopSize, 2);
    bus.set(g, hotcueSetLoopKey(1), 1);
    expect(bus.get(g, hotcuePositionKey(1))).toBe(48000);
    expect(bus.get(g, hotcueEndPositionKey(1))).toBe(48000 + 2 * 24000);
  });

  it('activating a saved loop engages the loop and jumps to its start', () => {
    const { bus, g, loops, seeks } = setupLoops();
    bus.set(g, DeckKeys.loopStartPosition, 1000);
    bus.set(g, DeckKeys.loopEndPosition, 5000);
    bus.set(g, hotcueSetLoopKey(4), 1);
    bus.set(g, hotcueActivateKey(4), 1);
    expect(loops).toContainEqual([1000, 5000, true]);
    expect(seeks.at(-1)).toBe(1000);
  });

  it('clear wipes position, type, end and color', () => {
    const { bus, g } = setupLoops();
    bus.set(g, hotcueSetKey(1), 1);
    bus.set(g, hotcueClearKey(1), 1);
    expect(bus.get(g, hotcuePositionKey(1))).toBe(-1);
    expect(bus.get(g, hotcueTypeKey(1))).toBe(HOTCUE_TYPE_NONE);
    expect(bus.get(g, hotcueColorKey(1))).toBe(0);
  });

  it('intro/outro markers set, jump and clear', () => {
    const { bus, g, seeks, setPos } = setupLoops();
    setPos(7777);
    bus.set(g, MarkerKeys.outroStartSet, 1);
    expect(bus.get(g, MarkerKeys.outroStartPosition)).toBe(7777);
    setPos(0);
    bus.set(g, MarkerKeys.outroStartActivate, 1);
    expect(seeks.at(-1)).toBe(7777);
    bus.set(g, MarkerKeys.outroStartClear, 1);
    expect(bus.get(g, MarkerKeys.outroStartPosition)).toBe(-1);
  });

  it('resetForLoad clears every per-track cue', () => {
    const { bus, g } = setupLoops();
    bus.set(g, hotcueSetKey(5), 1);
    bus.set(g, MarkerKeys.introStartSet, 1);
    bus.set(g, DeckKeys.cuePoint, 999);
    CueControl.resetForLoad(bus, g);
    expect(bus.get(g, hotcuePositionKey(5))).toBe(-1);
    expect(bus.get(g, hotcueEnabledKey(5))).toBe(0);
    expect(bus.get(g, MarkerKeys.introStartPosition)).toBe(-1);
    expect(bus.get(g, DeckKeys.cuePoint)).toBe(0);
  });
});
