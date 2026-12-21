import {Meter} from '../Prepare.js'
/**
 * Deck — one deck's UI: load, transport, tempo, EQ, volume, and the waveform.
 * Everything binds to the control bus via useControl. Loading a track runs the
 * decode → peaks → engine.loadTrack pipeline.
 */

import { useState, useCallback, useRef } from 'react';
import { deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { useDj, useControl, useControlValue } from '../dj-context.js';
import { PadGrid } from './PadGrid.js';
import { Platter } from './Platter.js';
import { OverviewStrip } from './OverviewStrip.js';
import { KeyShift } from './KeyShift.js';
import { ContextMenu, type ContextMenuState } from './ContextMenu.js';
import { applyAutoCues } from '../auto-cues.js';
import { useDeckTrack } from '../deck-state.js';
import { LyricStrip } from './LyricStrip.js';
import { loadTrackToDeck } from '../track-loader.js';

interface Props {
  deckIndex: number; // 0-based
  side?: 'left' | 'right';
  /** Decks 3/4 in the 4-deck layout: no platter, no pads (transport + overview only). */
  compact?: boolean;
  /** Decks 1/2 in the 4-deck layout: no platter (keeps the pads). */
  slim?: boolean;
}

export function Deck({ deckIndex, side = 'left', compact = false, slim = false }: Props): React.JSX.Element {
  const { engine, bus, analysis, started, start, bpmControl } = useDj();
  const grp = deckGroup(deckIndex + 1);

  const [play, setPlay] = useControl(grp, DeckKeys.play);
  const [keylock, setKeylock] = useControl(grp, DeckKeys.keylock);
  const [bpmLock, setBpmLock] = useControl(grp, DeckKeys.bpmLock);
  const [sync, setSync] = useControl(grp, DeckKeys.syncEnabled);
  const [quantize, setQuantize] = useControl(grp, DeckKeys.quantize);
  const [slip, setSlip] = useControl(grp, DeckKeys.slipEnabled);
  const [vinylOn, setVinylOn] = useControl(grp, DeckKeys.vinylcontrolEnabled);
  const vinylStatus = useControlValue(grp, DeckKeys.vinylcontrolStatus);
  const variableTempo = useControlValue(grp, DeckKeys.variableTempo);
  const [reverse, setReverse] = useControl(grp, DeckKeys.reverse);
  const [censor, setCensor] = useState(false);
  const trackLoaded = useControlValue(grp, DeckKeys.trackLoaded);
  const duration = useControlValue(grp, DeckKeys.duration);
  const rateRatio = useControlValue(grp, DeckKeys.rateRatio);

  const [dragOver, setDragOver] = useState(false);
  const [gridMenu, setGridMenu] = useState<ContextMenuState | null>(null);
  const deckTrack = useDeckTrack(deckIndex);
  const trackName = deckTrack.artist
    ? `${deckTrack.artist} - ${deckTrack.title ?? ''}`
    : (deckTrack.title ?? '');

  // Load a file's bytes into this deck via the shared pipeline (decode → peaks →
  // engine → analysis → deck-state). Loading state shows on the platter (bus `loading`
  // control, set by loadTrackToDeck), so no local flag needed here.
  const load = useCallback(
    async (file: { name: string; data: ArrayBuffer; path?: string }, libraryId?: number) => {
      if (!started) await start();
      await loadTrackToDeck({ engine, bus, analysis }, deckIndex, {
        file,
        coverPath: file.path,
        libraryId,
      });
    },
    [engine, bus, analysis, deckIndex, started, start],
  );

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);

      // 1. Drag from the library (a track id) → load that track to THIS deck.
      const libId = e.dataTransfer.getData('application/x-dj-track-id');
      if (libId) {
        const file = await window.dj.readTrackById(Number(libId));
        if (file) await load(file, Number(libId));
        return;
      }

      // 2. Drag a file from the OS.
      const f = e.dataTransfer.files[0] as (File & { path?: string }) | undefined;
      if (!f) return;
      if (f.path) {
        await load(await window.dj.readTrack(f.path));
      } else {
        await load({ name: f.name, data: await f.arrayBuffer() });
      }
    },
    [load],
  );

  const togglePlay = useCallback(async () => {
    if (!started) {
      await start();
    }
    // Browsers auto-suspend the AudioContext; resume on the play gesture so
    // pressing play always actually produces sound (not just advances state).
    const ctx = engine.audioContext;
    if (ctx && ctx.state === 'suspended') {
      await ctx.resume();
    }
    setPlay(play > 0.5 ? 0 : 1);
  }, [started, start, play, setPlay, engine]);

  // CUE — standard Pioneer/CDJ behavior (per the DJ-software spec):
  //  press while PLAYING            → jump back to the cue point + pause (back-cue)
  //  press while PAUSED AT the cue  → preview: play from the cue while held
  //  press while PAUSED elsewhere   → set the cue point here (paused, silent)
  //  release after a preview        → snap back to the cue point + pause
  // The cue point defaults to track start on load, so CUE always has a target.
  const cuePreviewing = useRef(false);
  const cueDown = useCallback(() => {
    if (play > 0.5) {
      // back-cue: return to the cue point and pause
      bus.set(grp, DeckKeys.cueGotoAndStop, 1);
      return;
    }
    // paused: are we AT the cue point? (within ~1/8 sec)
    const frames = bus.get(grp, DeckKeys.trackSamples);
    const cuePos = bus.get(grp, DeckKeys.cuePoint);
    const posFrames = bus.get(grp, DeckKeys.playPosition) * frames;
    const atCue = cuePos >= 0 && Math.abs(posFrames - cuePos) < 48000 / 8;
    if (atCue) {
      // preview: play from the cue while held
      cuePreviewing.current = true;
      setPlay(1);
    } else {
      // set a new cue point here
      bus.set(grp, DeckKeys.cueSet, 1);
    }
  }, [play, bus, grp, setPlay]);
  const cueUp = useCallback(() => {
    if (cuePreviewing.current) {
      cuePreviewing.current = false;
      setPlay(0);
      bus.set(grp, DeckKeys.cueGotoAndStop, 1); // snap back to the cue
    }
  }, [bus, grp, setPlay]);

  // Temporary pitch bend: while held, add a small offset to the rate slider; on
  // release, restore. For manual beatmatching (nudge a deck into phase).
  const startBend = useCallback(
    (dir: number) => {
      const base = bus.get(grp, DeckKeys.rate);
      bus.set(grp, DeckKeys.rate, base + dir * 0.08);
      const end = () => {
        bus.set(grp, DeckKeys.rate, base);
        window.removeEventListener('pointerup', end);
      };
      window.addEventListener('pointerup', end);
    },
    [bus, grp],
  );

  const effectiveBpm = useControlValue(grp, DeckKeys.fileBpm) * rateRatio;
  const posFraction = useControlValue(grp, DeckKeys.playPosition);

  return (
    <section
      className={`deck ${side} ${compact ? 'compact' : ''} ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={(e) => {
        // only clear when leaving the deck entirely, not crossing children
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={onDrop}
      aria-label={`Deck ${deckIndex + 1}`}
    >
      {/* top: a large spinning platter (the focal point, Serato/rekordbox style) with the
          track info stacked beside it filling the record's height. Transport goes BELOW
          the waveform (convention), not crammed in beside the record. */}
      <div className="deck-top">
        {!compact && !slim && <Platter deckIndex={deckIndex} coverUrl={deckTrack.coverUrl} />}
        <div className="deck-info">
          <div className="deck-info-head">
            <span className="deck-label">{deckIndex + 1}</span>
            <span className={`deck-title ${trackName ? '' : 'empty'}`} title={trackName}>
              {deckTrack.title ?? 'no track loaded'}
            </span>
          </div>
          <div className="deck-artist">{deckTrack.title&&<span style={{color:"var(--accent)",marginRight:8}}><Meter d={deckIndex}/></span>}{deckTrack.artist ?? ' '}</div>
          <div className="deck-readout">
            <span className="deck-time">{formatTime(duration * posFraction)}</span>
            <span className="deck-readout-total">
              -{formatTime(duration * (1 - posFraction))}
            </span>
          </div>
          <KeyShift deckIndex={deckIndex} />
          <div className="deck-bpmrow">
            <span className="deck-bpm">{effectiveBpm > 0 ? effectiveBpm.toFixed(1) : '--.-'}</span>
            {variableTempo > 0.5 && (
              <span className="deck-vartempo" title="Variable tempo: this recording drifts, so loops, beat jumps and quantize follow its real bars (a flexible grid) instead of one constant BPM">
                ~
              </span>
            )}
            <span className="deck-rate">
              {rateRatio >= 1 ? '+' : ''}
              {((rateRatio - 1) * 100).toFixed(1)}%
            </span>
            {/* BPM edit (Mixxx Adjust BPM): halve/double fix octave errors, lock freezes it */}
            <span className="bpm-edit" role="group" aria-label="Adjust BPM">
              <button className="tiny" title="Halve BPM (/2)" onClick={() => bpmControl.scale(deckIndex, 0.5)}>
                /2
              </button>
              <button className="tiny" title="Double BPM (x2)" onClick={() => bpmControl.scale(deckIndex, 2)}>
                x2
              </button>
              <button
                className={`tiny ${bpmLock > 0.5 ? 'active' : ''}`}
                title="Lock BPM (re-analysis won't change it)"
                onClick={() => setBpmLock(bpmLock > 0.5 ? 0 : 1)}
              >
                {bpmLock > 0.5 ? '🔒' : '🔓'}
              </button>
              <button
                className="tiny"
                title="Tap tempo: tap along with the beat (4+ taps)"
                onMouseDown={() => bus.set(grp, DeckKeys.bpmTap, 1)}
              >
                TAP
              </button>
              <button
                className="tiny"
                title="Beatgrid: nudge, snap to the playhead, align to the other deck, undo"
                onClick={(e) => {
                  const pulse = (k: string) => () => bus.set(grp, k, 1);
                  setGridMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      { label: 'Grid earlier (10 ms)', icon: '◂', onClick: pulse(DeckKeys.beatsTranslateEarlier) },
                      { label: 'Grid later (10 ms)', icon: '▸', onClick: pulse(DeckKeys.beatsTranslateLater) },
                      { label: 'Shift by half a beat', icon: '½', onClick: pulse(DeckKeys.beatsTranslateHalf) },
                      { label: 'Beat on the playhead', icon: '⌖', onClick: pulse(DeckKeys.beatsTranslateCurpos) },
                      { label: 'Align to the other deck', icon: '⇄', onClick: pulse(DeckKeys.beatsTranslateMatchAlignment) },
                      { separator: true },
                      { label: 'BPM +0.01', onClick: () => bpmControl.setBpm(deckIndex, bus.get(grp, DeckKeys.fileBpm) + 0.01) },
                      { label: 'BPM -0.01', onClick: () => bpmControl.setBpm(deckIndex, bus.get(grp, DeckKeys.fileBpm) - 0.01) },
                      { separator: true },
                      { label: 'Undo grid change', icon: '↶', onClick: pulse(DeckKeys.beatsUndoAdjustment) },
                      { separator: true },
                      {
                        label: 'Auto cues (intro / vocal / drop / break / outro)',
                        icon: '✦',
                        onClick: () => {
                          try {
                            const placed = applyAutoCues(bus, deckIndex);
                            console.log(`[auto-cues] deck ${deckIndex + 1}: ${placed.map((c) => c.label).join(', ') || 'nothing found'}`);
                          } catch (err) {
                            console.warn('[auto-cues]', err);
                          }
                        },
                      },
                    ],
                  });
                }}
              >
                GRID
              </button>
            </span>
            <ContextMenu state={gridMenu} onClose={() => setGridMenu(null)} />
          </div>
        </div>
      </div>

      <OverviewStrip deckIndex={deckIndex} />
      <LyricStrip deckIndex={deckIndex} libraryId={deckTrack.libraryId} />

      <div className="deck-transport">
        <button
          className="cue-btn"
          onPointerDown={cueDown}
          onPointerUp={cueUp}
          onPointerLeave={cueUp}
          disabled={!trackLoaded}
          title="CUE (Pioneer/CDJ): playing → jump back to cue + pause. Paused at cue → hold to preview (plays while held, snaps back on release). Paused elsewhere → set cue here."
        >
          CUE
        </button>
        <button
          className={`play-btn ${play > 0.5 ? 'playing' : ''}`}
          onClick={togglePlay}
          disabled={!trackLoaded}
        >
          {play > 0.5 ? '❚❚' : '▶'}
        </button>
        <button
          className={`sync-btn tiny ${sync > 0.5 ? 'active' : ''}`}
          onClick={() => setSync(sync > 0.5 ? 0 : 1)}
          title="Beat sync: match tempo + phase-lock to the other deck"
        >
          SYNC
        </button>
        <button
          className={`tiny ${quantize > 0.5 ? 'active' : ''}`}
          onClick={() => setQuantize(quantize > 0.5 ? 0 : 1)}
          title="Quantize: snap overview seeks, cues and loops to the beat grid"
        >
          QNT
        </button>
        <button
          className={`tiny ${keylock > 0.5 ? 'active' : ''}`}
          onClick={() => setKeylock(keylock > 0.5 ? 0 : 1)}
          title="keylock (master tempo)"
        >
          🔒
        </button>
        <button className="tiny bend" onPointerDown={() => startBend(-1)} title="pitch bend down">
          ‹
        </button>
        <button className="tiny bend" onPointerDown={() => startBend(1)} title="pitch bend up">
          ›
        </button>
        <button
          className={`tiny vinyl-btn ${vinylOn > 0.5 ? 'active' : ''}`}
          data-status={vinylOn > 0.5 ? Math.round(vinylStatus) : 0}
          onClick={() => setVinylOn(vinylOn > 0.5 ? 0 : 1)}
          title="Vinyl control (DVS): play this deck from a timecode record or CD (set up in Preferences > Vinyl Control). Green = locked, amber = moving without a position fix, red = no timecode."
        >
          VINYL
        </button>
        <button
          className={`tiny ${slip > 0.5 ? 'active' : ''}`}
          onClick={() => setSlip(slip > 0.5 ? 0 : 1)}
          title="Slip: loops, scratches and reverse play over a ghost track; turn off (or release) to land where the song would be"
        >
          SLIP
        </button>
        <button
          className={`tiny ${reverse > 0.5 || censor ? 'active' : ''}`}
          onPointerDown={(e) => {
            if (e.shiftKey) {
              setReverse(reverse > 0.5 ? 0 : 1); // shift: latch reverse play
              return;
            }
            setCensor(true);
            bus.set(grp, DeckKeys.reverseRoll, 1); // hold: censor (reverse over slip)
            const up = () => {
              setCensor(false);
              bus.set(grp, DeckKeys.reverseRoll, 0);
              window.removeEventListener('pointerup', up);
            };
            window.addEventListener('pointerup', up);
          }}
          title="Hold: CENSOR (plays backwards, lands back in time on release). Shift-click: latch reverse play."
        >
          REV
        </button>
        {/* Headphone cue (PFL) lives in the mixer channel strip now (below the fader). */}
      </div>

      {!compact && <PadGrid deckIndex={deckIndex} />}
    </section>
  );
}

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) {
    return '0:00';
  }
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
